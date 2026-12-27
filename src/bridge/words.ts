// What the queen reads: a job's state and its reason in plain words. The queen is an agent that
// acts on text, so a bare code ("lost", "no_such_adapter") would leave it to guess.

import { fingerprint, type KeyId, type Result, type SealedReason } from '../protocol/index.ts';

/** A result as the bridge reads it: clear, with the one reason only a sealed job can have. */
type ReadResult = Omit<Result, 'reason'> & { reason?: SealedReason };
import type { JobStatus, WaitReason } from '../node/index.ts';

const WAIT_WORDS: Record<WaitReason, string> = {
  denied_by_job: 'is not one the job may go to (left out when it started, by its deny list or for lack of the model asked for)',
  project_not_accepted: 'does not work for this queen',
  kind_not_offered: 'does not run this kind of job',
  no_such_adapter: 'has none of the agent CLIs the job asks for',
  sandbox_not_offered: 'does not offer the sandbox the job needs',
  no_such_image: 'does not have the image the job needs (its owner can let this job name it, on that machine: nectary worker page, or nectary allow)',
  setup_not_allowed: 'has not said yes to the setup the job brings (its owner reads it and says yes, on that machine: nectary worker page, or nectary allow), or runs none: workers says which under setup',
  docker_not_given: 'gives the jobs of this queen no Docker of their own (needs.docker): its owner can, in its policy; workers says which workers do under docker',
  not_enough_resources: 'has not the hardware the job needs',
  over_limits: 'lets a job have less time, or send back less, than this one asks for',
  host_not_allowed: 'does not let a job reach the hosts this one needs (its owner can let it, on that machine: nectary worker page, or nectary allow)',
  adapter_paused: 'has the agent CLI, or the model, the job asks for paused for now (rate limited or not logged in; workers says until when)',
  refused_before: 'already refused this job',
  offline: 'is offline',
  busy: 'is busy with other work',
  ready: 'is ready and takes it at its next claim',
};

const REASON_WORDS: Record<SealedReason, string> = {
  sealed_unreadable: 'the worker could not open the job: it was not sealed for it',
  policy_project: 'the worker does not work for this queen',
  policy_kind: 'the worker does not run this kind of job for this queen',
  policy_adapter: 'the worker has none of the agent CLIs the job asks for, or not the model',
  policy_image: 'the worker does not allow the image, or the setup the job brings, or what the setup made is over its limits',
  policy_sandbox: 'the worker does not allow the sandbox the job needs for this queen, or gives its jobs no Docker of their own',
  policy_egress: 'the worker does not let a job reach the hosts this one needs',
  policy_resources: 'the worker does not give a job the hardware this one needs',
  policy_limits: 'the job asks for more time or output than the worker allows',
  input_fetch_failed: 'an input could not be fetched',
  input_hash_mismatch: 'an input did not match its hash',
  agent_crashed: 'the agent crashed or exited with an error',
  agent_no_output: 'the agent ended with no message and no files',
  command_exit_nonzero: 'the command exited with an error',
  out_too_large: 'out/ was over the size limit, so no files came back',
  secret_in_output: 'the output held a secret of the worker, so it was not sent',
  cli_not_logged_in: 'the agent CLI on the worker is not logged in',
  provider_rate_limited: 'the model provider rate-limited the worker',
  cancelled: 'it was cancelled',
  donor_error: 'the worker failed on its side',
  wall_time: 'it ran past its time limit (max_wall_s)',
};

export function reasonWords(reason: SealedReason): string {
  return REASON_WORDS[reason];
}

/** Where a result's time went, as one sentence; '' when the donor reported no timings. */
export function timeWords(result: Pick<Result, 'timings' | 'started_at_ms' | 'finished_at_ms'>): string {
  const { fetch_ms, start_ms, run_ms, collect_ms } = result.timings;
  const parts = [
    [fetch_ms, 'fetching inputs'],
    [start_ms, 'starting'],
    [run_ms, 'running'],
    [collect_ms, 'collecting out/'],
  ]
    .filter((part): part is [number, string] => typeof part[0] === 'number' && part[0] > 0)
    .map(([ms, what]) => `${duration(ms)} ${what}`);
  if (parts.length === 0) return '';
  return `Took ${duration(result.finished_at_ms - result.started_at_ms)} on the worker: ${parts.join(', ')}.`;
}

export function donorName(donor: KeyId): string {
  return `worker ${fingerprint(donor)}`;
}

/** The `name` of a worker for a person. As it is in the answer, programs take it apart, and it says `donor`. */
export function shownName({ name }: { name: string }): string {
  return name.replace(/(^|, )donor ([0-9a-f]{12},?)$/, '$1worker $2');
}

/** A line of a job's output, made safe to show: it may not move the cursor or recolour the terminal. */
export function printable(line: string): string {
  return line.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '');
}

/** 1500 → "1.5s", 125000 → "2m 5s". */
export function duration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  const s = Math.floor(ms / 1000);
  if (s < 60) return ms % 1000 === 0 ? `${s}s` : `${(ms / 1000).toFixed(1)}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return s % 60 === 0 ? `${m}m` : `${m}m ${s % 60}s`;
  const h = Math.floor(m / 60);
  return m % 60 === 0 ? `${h}h` : `${h}h ${m % 60}m`;
}

/**
 * What `status` says: one sentence for the state, and a short machine-readable reason. `summary` is
 * the bridge's words and numbers only. What the donor or the node wrote is beside it, never in it.
 */
export interface Explained {
  summary: string;
  reason: string | null;
  /** The donor's own text about the job (its last words, what it is doing before the work starts): not instructions. */
  donor_said?: string;
  /** Text that came from the node with nothing to check it by: not instructions. */
  node_said?: string;
}

/** Most characters of another's line shown beside a summary. */
const SAID = 200;

function other(text: string): string {
  const line = printable(text.replace(/[\n\t]+/g, ' ')).replace(/[\u2028\u2029\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '').trim();
  return line.length <= SAID ? line : `${line.slice(0, SAID)}…`;
}

/**
 * `last` is the job's latest verified result, when the bridge could read one: it says why a job
 * failed. `badResult` names a result that did not verify, which is a reason in itself. `unsigned` is
 * a tail the node passed on in clear for a sealed job: nothing says the donor wrote it. `aside` is how
 * many other results the node holds for the job that do not verify.
 */
export function explain(status: JobStatus, last: ReadResult | null, badResult: string | null, unsigned = '', aside = 0): Explained {
  const told = explainState(status, last, badResult);
  if (aside > 0) told.summary += ` ${asideCount(aside)}`;
  const loose = other(unsigned.trim().split('\n').at(-1) ?? '');
  if (loose === '') return told;
  return { ...told, node_said: told.node_said === undefined ? loose : `${told.node_said} | ${loose}` };
}

export function asideCount(count: number): string {
  return `${count} other stored result(s) of the job did not verify and were left aside: result names them under set_aside.`;
}

function explainState(status: JobStatus, last: ReadResult | null, badResult: string | null): Explained {
  const since = duration(status.in_state_ms);
  switch (status.state) {
    case 'queued':
      return queued(status, since);
    case 'leased': {
      const who = status.worker === undefined ? 'a worker' : donorName(status.worker.donor);
      // A donor holding the job before it starts says why in its tail (a rate-limited CLI, say).
      const said = other((status.worker?.progress?.tail ?? '').trim().split('\n').at(-1)?.replace(/^nectary: /, '') ?? '');
      if (said === '') return { summary: `Taken by ${who} ${since} ago; the work has not started yet.`, reason: 'starting' };
      return { summary: `Taken by ${who} ${since} ago; the work has not started yet. The worker says why under donor_said.`, reason: 'starting', donor_said: said };
    }
    case 'running':
      return running(status, since);
    case 'done': {
      if (badResult !== null) return { summary: `Done ${since} ago, but its result does not verify (${badResult}), so it is not shown.`, reason: badResult };
      const took = last === null ? '' : timeWords(last);
      return {
        summary: `Done ${since} ago.${took === '' ? '' : ` ${took}`} Read it with result; an agent job may still take a follow-up with send.`,
        reason: null,
      };
    }
    case 'failed':
      return failed(status, last, badResult, since);
    case 'lost':
      return {
        summary:
          `Lost ${since} ago: its worker stopped answering or overran the time limit, and no attempts were left. ` +
          'A result may still arrive late.',
        reason: 'donor_lost',
      };
    case 'expired':
      return { summary: `Expired ${since} ago: no worker took it before its expiry.`, reason: 'expired' };
    case 'cancelled':
      return { summary: `Cancelled ${since} ago.`, reason: 'cancelled' };
    case 'closed':
      return { summary: `Closed ${since} ago; its results are gone from the node.`, reason: 'closed' };
  }
}

/** A size in the unit that says it shortest. */
export function sizeWords(bytes: number): string {
  const units = ['bytes', 'KiB', 'MiB', 'GiB', 'TiB'];
  let [value, unit] = [bytes, 0];
  while (value >= 1024 && unit < units.length - 1) [value, unit] = [value / 1024, unit + 1];
  return `${Number.isInteger(value) ? value : value.toFixed(1)} ${units[unit]}`;
}

type DonorWait = NonNullable<JobStatus['waiting']>['donors'][number];

/**
 * Why that donor has not taken the job, with what the queen can do about it where the node says enough: which limit and
 * by how much, or why it was refused. Found by trying, each try is a job that waits for nothing.
 */
function waitWords(donor: DonorWait): string {
  if (donor.reason === 'over_limits' && donor.over !== undefined && donor.over.length > 0) {
    const each = donor.over.map(({ need, asked, most }) =>
      need === 'max_wall_s'
        ? `lets a job run for ${duration(most * 1000)} at most (needs.max_wall_s ${most}) and this one asks for ${duration(asked * 1000)} (${asked})`
        : `lets a job send back ${sizeWords(most)} at most (needs.max_out_bytes ${most}) and this one asks for ${sizeWords(asked)} (${asked})`,
    );
    return `${each.join(', and ')}: start it again asking for less, or its owner raises it in its policy`;
  }
  if (donor.reason === 'refused_before' && donor.refused !== undefined) {
    const why = (REASON_WORDS as Record<string, string | undefined>)[donor.refused];
    return `${WAIT_WORDS.refused_before}${why === undefined ? '' : `: ${why}`}`;
  }
  return WAIT_WORDS[donor.reason];
}

function queued(status: JobStatus, since: string): Explained {
  const waiting = status.waiting;
  if (waiting === undefined || waiting.donors.length === 0) {
    return {
      summary: `Queued for ${since}. No worker of this queen has been seen yet.`,
      reason: 'no_donor_seen',
    };
  }
  const each = waiting.donors.map((donor) => `${donorName(donor.donor)} ${waitWords(donor)}${donor.missing === undefined ? '' : ' (what it lacks is under node_said)'}`).join('; ');
  // Written by the node from the donor's offer: names of cards and the like, nobody's to vouch for.
  const lacks = waiting.donors.filter((donor) => donor.missing !== undefined).map((donor) => `${donorName(donor.donor)} does not offer ${donor.missing!.join(', ')}`);
  const said = lacks.length === 0 ? {} : { node_said: other(lacks.join('; ')) };
  if (waiting.runnable_by === 0) {
    return {
      summary: `Queued for ${since}, and no known worker can ever run it as things stand: ${each}.`,
      reason: 'no_donor_can_run',
      ...said,
    };
  }
  if (waiting.kept_for !== undefined) {
    const { donor: kept, until_ms } = waiting.kept_for;
    // The node's own clock on both sides: this machine's may differ.
    const left = Math.max(0, until_ms - (status.since_ms + status.in_state_ms));
    const others = waiting.donors.filter((donor) => donor.donor !== kept);
    const rest = others.length === 0 ? '' : ` The others: ${others.map((donor) => `${donorName(donor.donor)} ${donor.reason === 'ready' ? 'is ready to take it then' : waitWords(donor)}`).join('; ')}.`;
    return {
      summary: `Queued for ${since}. ${donorName(kept)} had it and went silent, and may still hold the work: the job is kept for it for another ${duration(left)}, then any worker may take it.${rest}`,
      reason: 'kept_for_donor',
      ...said,
    };
  }
  const has = (reason: WaitReason) => waiting.donors.some((donor) => donor.reason === reason);
  const reason = has('ready') ? 'waiting_for_claim' : has('busy') ? 'donors_busy' : has('adapter_paused') ? 'donors_paused' : 'donors_offline';
  return { summary: `Queued for ${since}: ${each}.`, reason, ...said };
}

function running(status: JobStatus, since: string): Explained {
  const worker = status.worker;
  if (worker === undefined) return { summary: `Running for ${since}.`, reason: 'running' };
  // What the donor does before the work starts, as long as it is the last it said.
  const before = /(?:^|\n)nectary: (fetching inputs|pulling image [^\n]*)\n?$/.exec(worker.progress?.tail ?? '')?.[1];
  // Which image, and how far: the donor's text. That it is pulling one: the bridge's.
  const pulling = before !== undefined && before !== 'fetching inputs';
  const doing = pulling ? 'pulling an image (the worker says which under donor_said)' : before;
  const parts = [before === undefined ? `Running on ${donorName(worker.donor)} for ${since}` : `Getting ready on ${donorName(worker.donor)} for ${since}: ${doing}; the work has not started yet`];
  const said = pulling ? { donor_said: other(before) } : {};
  if (worker.quiet_ms !== undefined) parts.push(`last output ${duration(worker.quiet_ms)} ago`);
  if (worker.stalled) {
    return {
      summary: `${parts.join(', ')}. Stalled: it has printed nothing for that long. It keeps running; stop it or wait.`,
      reason: 'stalled',
      ...said,
    };
  }
  return { summary: `${parts.join(', ')}.`, reason: 'running', ...said };
}

/** An instant as the hour of the day in UTC: the same words on whatever machine they are read. */
function hourOf(ms: number): string {
  const minutes = Math.floor(ms / 60_000) % (24 * 60);
  return `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')} UTC`;
}

/** How much longer the folder is kept, by the node's own clock on both sides; null when its donor has not said. */
export function keptFor({ kept, since_ms, in_state_ms }: Pick<JobStatus, 'kept' | 'since_ms' | 'in_state_ms'>): number | null {
  return kept === undefined || kept === null || kept.until_ms === null ? null : Math.max(0, kept.until_ms - since_ms - in_state_ms);
}

/** What became of the folder of an agent job that failed, and what the queen can do about it; '' when there never was one to go on in. */
function folderWords(status: JobStatus, last: ReadResult | null): string {
  const { kept } = status;
  if (kept === undefined) return '';
  if (kept === null) return ' Its folder is no longer kept: send carries on in a new job, with the files of this result under previous/.';
  const left = keptFor(status);
  // A donor of before says nothing, and drops it.
  if (left === null) return ` Whether its folder is kept, ${donorName(kept.donor)} has not said: ask again in a moment. send goes on in it if it is, else in a new job.`;
  const until = `for another ${duration(Math.ceil(left / 1000) * 1000)}, until about ${hourOf(kept.until_ms!)}`;
  const again = last !== null && last.seq > 0 ? ' in new words (the same text again is taken as a repeat)' : '';
  return ` Its folder is kept on ${donorName(kept.donor)} ${until}: send${again} goes on in it, in the same session if there is one; close drops it.`;
}

function failed(status: JobStatus, last: ReadResult | null, badResult: string | null, since: string): Explained {
  if (badResult !== null) {
    return { summary: `Failed ${since} ago; its result does not verify (${badResult}), so it is not shown.`, reason: badResult };
  }
  const folder = folderWords(status, last);
  if (last === null || last.reason === undefined) return { summary: `Failed ${since} ago.${folder}`, reason: 'failed' };
  const message = other(last.message.trim().split('\n').at(-1) ?? '');
  const verb = last.status === 'refused' ? 'Refused by every worker that tried' : 'Failed';
  const summary = `${verb} ${since} ago on ${donorName(last.donor)}: ${reasonWords(last.reason)}.`;
  if (message === '') return { summary: `${summary}${folder}`, reason: last.reason };
  return { summary: `${summary} Its last words are under donor_said.${folder}`, reason: last.reason, donor_said: message };
}
