// What the donor shows its owner: the node, the projects it works for, and the jobs in hand with
// the last lines they printed. It runs on the donor's own machine, so the output may show.

import { reasonWords } from '../bridge/index.ts';
import { NoReply, pausedName, type DonorEvent, type DonorSnapshot, type NodeLink } from '../donor/index.ts';
import { fingerprint, NectaryError, type ErrorCode } from '../protocol/index.ts';
import type { Clock } from '../ports.ts';
import { ago, short, type EventLog, type Line, type Size } from './screen.ts';

/** Whether the node answers: null before the first call ends. */
export interface NodeContact {
  answers: boolean | null;
  since_ms: number;
}

const REFUSED: ErrorCode[] = ['bad_request', 'bad_signature', 'forbidden', 'unauthenticated'];

/** The same link, noting when the node stops answering and when it is back. */
export function watchLink(link: NodeLink, clock: Clock, log: EventLog): { link: NodeLink; contact: NodeContact } {
  const contact: NodeContact = { answers: null, since_ms: clock.nowMs() };
  let refused = '';
  const mark = (answers: boolean): void => {
    if (contact.answers === answers) return;
    if (!answers) log.add(clock.nowMs(), 'the node does not answer; jobs in hand go on, and it is tried again');
    else log.add(clock.nowMs(), contact.answers === null ? 'connected to the node' : 'the node answers again');
    contact.answers = answers;
    contact.since_ms = clock.nowMs();
  };
  const seen = async <T>(call: Promise<T>, cut?: AbortSignal): Promise<T> => {
    try {
      const answer = await call;
      mark(true);
      refused = '';
      return answer;
    } catch (thrown) {
      // The donor hung up: that says nothing of the node.
      if (cut?.aborted === true) throw thrown;
      // An error the node answered with is an answer.
      mark(!(thrown instanceof NoReply));
      // Not one call's trouble but the donor's: said once, or it would look connected and idle for ever.
      if (thrown instanceof NectaryError && REFUSED.includes(thrown.code) && refused !== thrown.message) {
        refused = thrown.message;
        log.add(clock.nowMs(), `the node refuses this donor: ${thrown.message}`);
      }
      throw thrown;
    }
  };
  return {
    contact,
    link: {
      claim: (claimId, offer, waitMs, cut) => seen(link.claim(claimId, offer, waitMs, cut), cut),
      heartbeat: (leaseId, beat) => seen(link.heartbeat(leaseId, beat)),
      putBlob: (project, sha256, bytes) => seen(link.putBlob(project, sha256, bytes)),
      getBlob: (project, sha256) => seen(link.getBlob(project, sha256)),
      result: (leaseId, envelope) => seen(link.result(leaseId, envelope)),
    },
  };
}

export function donorEventText(event: DonorEvent): string {
  const job = `job ${short(event.job_id)}`;
  const what = (seq: number): string => (seq === 0 ? job : `${job} (follow-up ${seq})`);
  switch (event.kind) {
    case 'started':
      return `${what(event.seq)} started, for project ${fingerprint(event.project)}`;
    case 'ended':
      return `${what(event.seq)} ${event.status} in ${ago(event.ran_ms)}${event.reason === undefined ? '' : `: ${reasonWords(event.reason)}`}`;
    case 'refused':
      return `${job} refused: ${reasonWords(event.reason)}`;
    case 'restored':
      return `${job} carried over from before the donor stopped: ${event.phase === 'idle' ? 'kept for a follow-up' : 'its result is still to be sent'}`;
    case 'withdrawn':
      return `${job} stopped: its project ${fingerprint(event.project)} was taken out of the policy`;
    case 'cancelled':
      return `${job} cancelled by its project`;
  }
}

export interface DonorScreen {
  id: string;
  node: string;
  contact: NodeContact;
  snapshot: DonorSnapshot;
  log: EventLog;
  now_ms: number;
}

const MARK = { waiting: 'wait', running: 'run', sending: 'run', idle: 'good' } as const;
const PHASES = { waiting: 'waiting to start', running: 'running', sending: 'sending its result', idle: 'kept for a follow-up' } as const;

export function donorLines(view: DonorScreen, size: Size): Line[] {
  const { snapshot, contact, now_ms: now } = view;
  const { policy } = snapshot;
  const lines: Line[] = [{ text: `nectary donor ${fingerprint(view.id)}`, style: 'brand' }];
  const since = ago(now - contact.since_ms);
  if (contact.answers === null) lines.push({ text: `node ${view.node}: connecting for ${since}`, style: 'wait' });
  else if (contact.answers) lines.push({ text: `node ${view.node}: connected for ${since}`, style: 'good' });
  else lines.push({ text: `node ${view.node}: no answer for ${since}, trying again`, style: 'bad' });
  lines.push({ text: `slots: ${snapshot.free_slots} free of ${policy.slots}   agents: ${policy.adapters.join(', ') || 'none'}` });
  for (const pause of snapshot.paused) {
    const until = pause.until_ms === null ? 'not logged in: log it in and restart the donor' : `rate limited, back in ${ago(pause.until_ms - now)}`;
    lines.push({ text: `${pausedName(pause)} paused: ${until}`, style: 'bad' });
  }

  lines.push({ text: '' }, { text: 'Projects', style: 'section' });
  const projects = Object.entries(policy.projects);
  if (projects.length === 0) lines.push({ text: '  none: this donor takes no work', style: 'dim' });
  else if (policy.auto === true) lines.push({ text: '  auto: each gets what its jobs ask for, a Docker of its own too', style: 'dim' });
  for (const [project, allowed] of projects) {
    const tools = allowed.agent_tools ?? [];
    const agent = allowed.kinds.includes('agent') ? `; agents may run: ${tools.join(', ') || 'no command'}` : '';
    lines.push({ text: `  ${fingerprint(project)}  ${allowed.kinds.join(', ')} on ${allowed.sandboxes.join(', ')}${agent}` });
  }

  lines.push({ text: '' }, { text: 'Jobs', style: 'section' });
  if (snapshot.jobs.length === 0) lines.push({ text: '  none now', style: 'dim' });
  const order = ['running', 'waiting', 'sending', 'idle'];
  const jobs = [...snapshot.jobs].sort((a, b) => order.indexOf(a.phase) - order.indexOf(b.phase));
  // The state and the log keep their place: what is left goes to the output of the busy jobs.
  const busy = jobs.filter((job) => job.phase !== 'idle').length;
  const room = busy === 0 ? 0 : Math.max(1, Math.floor((size.height - lines.length - jobs.length - 7) / busy));
  for (const job of jobs) {
    const quiet = job.phase === 'running' && job.output_at_ms !== null ? `, last output ${ago(now - job.output_at_ms)} ago` : '';
    const turn = job.seq === 0 ? '' : `, follow-up ${job.seq}`;
    const ended = job.phase === 'idle' ? `${job.ended ?? 'done'}, ` : '';
    const goes = job.phase === 'idle' && job.kept_until_ms !== undefined ? `, dropped in ${ago(Math.max(0, job.kept_until_ms - now))} at most` : '';
    lines.push({ text: `  ${short(job.job_id)}  ${job.kind} for ${fingerprint(job.project)}${turn}: ${ended}${PHASES[job.phase]} for ${ago(now - job.since_ms)}${quiet}${goes}`, mark: job.phase === 'idle' && (job.ended ?? 'done') !== 'done' ? 'bad' : MARK[job.phase] });
    if (job.phase === 'idle') continue;
    const tail = job.tail.split('\n').filter((line) => line.trim() !== '').slice(-Math.min(room, 10));
    for (const line of tail) lines.push({ text: `    | ${line}`, style: 'dim' });
  }

  lines.push({ text: '' }, { text: 'Lately', style: 'section' }, ...view.log.recent(now, Math.max(3, size.height - lines.length - 2)));
  return lines;
}
