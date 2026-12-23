// What the node shows its operator: donors, jobs by state with why and since when, and the last
// events. Metadata only. The operator is not trusted with more than running the node needs, so no
// instructions, inputs, output lines or file names are ever read for it.

import { duration, explain } from '../bridge/index.ts';
import { UNFINISHED, type DonorRecord, type JobRecord, type JobStatus, type Node, type NodeEvent, type Store } from '../node/index.ts';
import { fingerprint, isSettled, JOB_STATES, type JobState, type KeyId } from '../protocol/index.ts';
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

/** The same status with nothing the work printed. */
function withoutOutput(status: JobStatus): JobStatus {
  return status.worker === undefined ? status : { ...status, worker: { ...status.worker, progress: null } };
}

export interface NodeScreen {
  url: string;
  overview: NodeOverview;
  log: EventLog;
  now_ms: number;
  /** A donor silent for longer reads as offline: the node's lease period. */
  online_ms: number;
}

export function nodeLines(view: NodeScreen, height: number): Line[] {
  const { overview, now_ms: now } = view;
  const lines: Line[] = [{ text: `nectary node ${view.url}`, style: 'title' }, { text: '' }, { text: 'Donors', style: 'title' }];
  if (overview.donors.length === 0) lines.push({ text: '  none admitted', style: 'dim' });
  for (const donor of overview.donors) {
    const name = `  ${fingerprint(donor.donor)}`;
    if (donor.seen_ms === null || donor.offer === null) {
      lines.push({ text: `${name}  never seen`, style: 'dim' });
      continue;
    }
    const seen = ago(now - donor.seen_ms);
    if (now - donor.seen_ms > view.online_ms) {
      lines.push({ text: `${name}  offline, last seen ${seen} ago`, style: 'bad' });
      continue;
    }
    const has = [...donor.offer.kinds, ...donor.offer.adapters].join(', ') || 'nothing';
    const jobs = donor.jobs.length === 0 ? 'no job' : `on ${donor.jobs.map(short).join(', ')}`;
    lines.push({ text: `${name}  online, seen ${seen} ago; ${donor.offer.free_slots} free slot(s); runs ${has}; ${jobs}` });
  }

  lines.push({ text: '' }, { text: 'Jobs', style: 'title' });
  if (overview.open.length === 0) lines.push({ text: '  none waiting or running', style: 'dim' });
  // The oldest come first and the rest are counted: the events below keep their place.
  const room = Math.max(3, height - lines.length - 8);
  for (const job of overview.open.slice(0, room)) {
    lines.push({ text: `  ${short(job.job_id)}  ${fingerprint(job.project)}  ${job.summary}`, ...(job.stalled ? { style: 'bad' as const } : {}) });
  }
  if (overview.open.length > room) lines.push({ text: `  … ${overview.open.length - room} more`, style: 'dim' });
  const settled = Object.entries(overview.settled).map(([state, count]) => `${count} ${state}`);
  if (settled.length > 0) lines.push({ text: `  ended: ${settled.join(', ')}`, style: 'dim' });

  lines.push({ text: '' }, { text: 'Lately', style: 'title' }, ...view.log.recent(now, Math.max(3, height - lines.length - 2)));
  return lines;
}

export function nodeEventText(project: KeyId, event: NodeEvent): string {
  const job = `job ${short(event.job_id)} of ${fingerprint(project)}`;
  switch (event.kind) {
    case 'submitted':
      return `${job} submitted`;
    case 'state':
      return `${job} ${event.from} -> ${event.to}`;
    case 'stalled':
      return `${job} stalled on donor ${fingerprint(event.donor)}: nothing printed for ${duration(event.quiet_ms)}`;
    case 'resumed':
      return `${job} prints again on donor ${fingerprint(event.donor)}`;
  }
}

/** Logs every event committed from now on; those already in the store are history. */
export function logEvents(store: Store, log: EventLog): void {
  const cursors = new Map<KeyId, number>();
  for (const project of store.listProjects()) cursors.set(project, store.listEvents(project, 0).at(-1)?.cursor ?? 0);
  store.onEvents((project) => {
    for (const event of store.listEvents(project, cursors.get(project) ?? 0)) {
      cursors.set(project, event.cursor);
      log.add(event.at_ms, nodeEventText(project, event));
    }
  });
}
