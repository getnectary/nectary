// What the node shows its operator: donors, jobs by state with why and since when, and the last
// events. Metadata only. The operator is not trusted with more than running the node needs, so no
// instructions, inputs, output lines or file names are ever read for it.

import { duration, explain } from '../bridge/index.ts';
import { UNFINISHED, type DonorRecord, type JobRecord, type JobStatus, type Node, type NodeEvent, type Store } from '../node/index.ts';
import { fingerprint, isSettled, JOB_STATES, type JobState, type KeyId } from '../protocol/index.ts';
import { markOf } from './look.ts';
import { ago, short, type EventLog, type Line } from './screen.ts';

export interface NodeOverview {
  /** `offer`: what it said in its last claim; null for one never seen. */
  donors: Array<{ donor: KeyId; seen_ms: number | null; offer: DonorRecord['offer'] | null; jobs: string[] }>;
  /** Jobs that wait or run, oldest first, in plain words. */
  open: Array<{ job_id: string; project: KeyId; state: JobState; since_ms: number; summary: string; stalled: boolean }>;
  /** How many jobs are in each settled state. */
  settled: Partial<Record<JobState, number>>;
}

const SETTLED = JOB_STATES.filter((state) => isSettled(state));

export function nodeOverview(node: Node, store: Store, admitted: KeyId[]): NodeOverview {
  const overview: NodeOverview = { donors: [], open: [], settled: {} };
  const held = new Map<KeyId, string[]>();
  for (const project of store.listProjects()) {
    for (const state of SETTLED) {
      const count = store.countJobs(project, [state]);
      if (count > 0) overview.settled[state] = (overview.settled[state] ?? 0) + count;
    }
    for (const job of store.listJobs(project, UNFINISHED)) {
      const status = withoutOutput(node.jobs.status(project, job.job_id));
      if (status.worker !== undefined) held.set(status.worker.donor, [...(held.get(status.worker.donor) ?? []), job.job_id]);
      overview.open.push(openJob(job, status));
    }
  }
  const known = new Map<KeyId, DonorRecord>(store.listDonors().map((donor) => [donor.donor, donor]));
  for (const donor of admitted) {
    const record = known.get(donor);
    overview.donors.push({
      donor,
      seen_ms: record?.seen_ms ?? null,
      offer: record?.offer ?? null,
      jobs: held.get(donor) ?? [],
    });
  }
  return overview;
}

function openJob(job: JobRecord, status: JobStatus): NodeOverview['open'][number] {
  return {
    job_id: job.job_id,
    project: job.project,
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
  private ended: Array<{ project: KeyId; job_id: string; at_ms: number }> = [];

  constructor(node: Node, store: Store) {
    this.node = node;
    this.store = store;
    for (const project of store.listProjects()) this.hear(project);
    store.onEvents((project) => this.hear(project));
  }

  jobs(): NodeOverview['open'] {
    return this.ended.flatMap(({ project, job_id }) => {
      const job = this.store.getJob(project, job_id);
      // One that was let go of, or that goes on with more instructions.
      return job === null || !isSettled(job.state) ? [] : [openJob(job, withoutOutput(this.node.jobs.status(project, job_id)))];
    });
  }

  private hear(project: KeyId): void {
    for (const event of this.store.listEvents(project, this.cursors.get(project) ?? 0)) {
      this.cursors.set(project, event.cursor);
      if (event.kind !== 'state' || !isSettled(event.to)) continue;
      this.ended = [...this.ended.filter((one) => one.job_id !== event.job_id), { project, job_id: event.job_id, at_ms: event.at_ms }];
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
  /** A donor silent for longer reads as offline: the node's lease period. */
  online_ms: number;
  /** What a key is called at this node. Default its fingerprint. */
  nameOf?: (key: KeyId) => string;
}

export function nodeLines(view: NodeScreen, height: number): Line[] {
  const { overview, now_ms: now, nameOf = fingerprint } = view;
  const lines: Line[] = [{ text: `nectary node ${view.url}`, style: 'brand' }, ...(view.door ?? []).map((text) => ({ text, style: 'wait' as const })), { text: '' }, { text: 'Workers', style: 'section' }];
  if (overview.donors.length === 0) lines.push({ text: '  none admitted', style: 'dim' });
  for (const donor of overview.donors) {
    const name = `  ${nameOf(donor.donor)}`;
    if (donor.seen_ms === null || donor.offer === null) {
      lines.push({ text: `${name}  never seen`, style: 'dim', mark: 'off' });
      continue;
    }
    const seen = ago(now - donor.seen_ms);
    if (now - donor.seen_ms > view.online_ms) {
      lines.push({ text: `${name}  offline, last seen ${seen} ago`, style: 'bad', mark: 'bad' });
      continue;
    }
    const has = [...donor.offer.kinds, ...donor.offer.adapters].join(', ') || 'nothing';
    const jobs = donor.jobs.length === 0 ? 'no job' : `on ${donor.jobs.map(short).join(', ')}`;
    lines.push({ text: `${name}  online, seen ${seen} ago; ${donor.offer.free_slots} free slot(s); runs ${has}; ${jobs}`, mark: 'good' });
  }

  lines.push({ text: '' }, { text: 'Jobs', style: 'section' });
  if (overview.open.length === 0) lines.push({ text: '  none waiting or running', style: 'dim' });
  // The oldest come first and the rest are counted: the events below keep their place.
  const room = Math.max(3, height - lines.length - 8);
  for (const job of overview.open.slice(0, room)) {
    lines.push({ text: `  ${short(job.job_id)}  ${nameOf(job.project)}  ${job.summary}`, ...(job.stalled ? { style: 'bad' as const, mark: 'bad' as const } : { mark: markOf(job.state) }) });
  }
  if (overview.open.length > room) lines.push({ text: `  … ${overview.open.length - room} more`, style: 'dim' });
  const settled = Object.entries(overview.settled).map(([state, count]) => `${count} ${state}`);
  if (settled.length > 0) lines.push({ text: `  ended: ${settled.join(', ')}`, style: 'dim' });

  lines.push({ text: '' }, { text: 'Lately', style: 'section' }, ...view.log.recent(now, Math.max(3, height - lines.length - 2)));
  return lines;
}

export function nodeEventText(project: KeyId, event: NodeEvent, nameOf: (key: KeyId) => string = fingerprint): string {
  const job = `job ${short(event.job_id)} of ${nameOf(project)}`;
  switch (event.kind) {
    case 'submitted':
      return `${job} submitted`;
    case 'state':
      return `${job} ${event.from} -> ${event.to}`;
    case 'stalled':
      return `${job} stalled on worker ${nameOf(event.donor)}: nothing printed for ${duration(event.quiet_ms)}`;
    case 'resumed':
      return `${job} prints again on worker ${nameOf(event.donor)}`;
  }
}

/** Logs every event committed from now on; those already in the store are history. */
export function logEvents(store: Store, log: EventLog, nameOf?: (key: KeyId) => string): void {
  const cursors = new Map<KeyId, number>();
  for (const project of store.listProjects()) cursors.set(project, store.listEvents(project, 0).at(-1)?.cursor ?? 0);
  store.onEvents((project) => {
    for (const event of store.listEvents(project, cursors.get(project) ?? 0)) {
      cursors.set(project, event.cursor);
      log.add(event.at_ms, nodeEventText(project, event, nameOf));
    }
  });
}
