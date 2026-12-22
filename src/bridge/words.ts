// What the queen reads: a job's state and its reason in plain words. The queen is an agent that
// acts on text, so a bare code ("lost", "no_such_adapter") would leave it to guess.

import { fingerprint, type KeyId, type Result, type SealedReason } from '../protocol/index.ts';

/** A result as the bridge reads it: clear, with the one reason only a sealed job can have. */
type ReadResult = Omit<Result, 'reason'> & { reason?: SealedReason };
import type { JobStatus, WaitReason } from '../node/index.ts';

const WAIT_WORDS: Record<WaitReason, string> = {
  denied_by_job: 'is not on the job\'s donor list',
  project_not_accepted: 'does not accept this project',
  kind_not_offered: 'does not run this kind of job',
  no_such_adapter: 'has none of the agent CLIs the job asks for',
  sandbox_not_offered: 'does not offer the sandbox the job needs',
  no_such_image: 'does not have the image the job needs',
  not_enough_resources: 'has not the hardware the job needs',
  host_not_allowed: 'does not let a job reach the hosts this one needs',
  adapter_paused: 'has the agent CLI the job asks for paused for now (rate limited or not logged in; workers says until when)',
  refused_before: 'already refused this job',
  offline: 'is offline',
  busy: 'is busy with other work',
  ready: 'is ready and takes it at its next claim',
};

const REASON_WORDS: Record<SealedReason, string> = {
  sealed_unreadable: 'the donor could not open the job: it was not sealed for it',
  policy_project: 'the donor does not work for this project',
  policy_kind: 'the donor does not run this kind of job for this project',
  policy_adapter: 'the donor has none of the agent CLIs the job asks for',
  policy_image: 'the donor does not allow the image',
  policy_sandbox: 'the donor does not allow the sandbox the job needs for this project',
  policy_egress: 'the donor does not let a job reach the hosts this one needs',
  policy_resources: 'the donor does not give a job the hardware this one needs',
  policy_limits: 'the job asks for more time or output than the donor allows',
  input_fetch_failed: 'an input could not be fetched',
  input_hash_mismatch: 'an input did not match its hash',
  agent_crashed: 'the agent crashed or exited with an error',
  agent_no_output: 'the agent ended with no message and no files',
  command_exit_nonzero: 'the command exited with an error',
  out_too_large: 'out/ was over the size limit, so no files came back',
  secret_in_output: 'the output held a secret of the donor, so it was not sent',
  cli_not_logged_in: 'the agent CLI on the donor is not logged in',
  provider_rate_limited: 'the model provider rate-limited the donor',
  cancelled: 'it was cancelled',
  donor_error: 'the donor failed on its side',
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
  return `Took ${duration(result.finished_at_ms - result.started_at_ms)} on the donor: ${parts.join(', ')}.`;
}

export function donorName(donor: KeyId): string {
  return `donor ${fingerprint(donor)}`;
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

/** What `status` says: one sentence for the state, and a short machine-readable reason. */
export interface Explained {
  summary: string;
  reason: string | null;
}

/**
 * `last` is the job's latest verified result, when the bridge could read one: it says why a job
 * failed. `badResult` names a result that did not verify, which is a reason in itself.
 */
export function explain(status: JobStatus, last: ReadResult | null, badResult: string | null): Explained {
  const since = duration(status.in_state_ms);
  switch (status.state) {
    case 'queued':
      return queued(status, since);
    case 'leased': {
      const who = status.worker === undefined ? 'a donor' : donorName(status.worker.donor);
      // A donor holding the job before it starts says why in its tail (a rate-limited CLI, say).
      const said = (status.worker?.progress?.tail ?? '').trim().split('\n').at(-1)?.replace(/^nectary: /, '') ?? '';
      return { summary: `Taken by ${who} ${since} ago; the work has not started yet${said === '' ? '' : `: ${said}`}.`, reason: 'starting' };
    }
    case 'running':
      return running(status, since);
    case 'done': {
      const took = last === null ? '' : timeWords(last);
      return {
        summary: `Done ${since} ago.${took === '' ? '' : ` ${took}`} Read it with result; an agent job may still take a follow-up with send.`,
        reason: null,
      };
    }
    case 'failed':
      return failed(last, badResult, since);
    case 'lost':
      return {
        summary:
          `Lost ${since} ago: its donor stopped answering or overran the time limit, and no attempts were left. ` +
          'A result may still arrive late.',
        reason: 'donor_lost',
      };
    case 'expired':
      return { summary: `Expired ${since} ago: no donor took it before its expiry.`, reason: 'expired' };
    case 'cancelled':
      return { summary: `Cancelled ${since} ago.`, reason: 'cancelled' };
    case 'closed':
      return { summary: `Closed ${since} ago; its results are gone from the node.`, reason: 'closed' };
  }
}

function queued(status: JobStatus, since: string): Explained {
  const waiting = status.waiting;
  if (waiting === undefined || waiting.donors.length === 0) {
    return {
      summary: `Queued for ${since}. No donor that accepts this project has been seen yet.`,
      reason: 'no_donor_seen',
    };
  }
  const each = waiting.donors.map((donor) => `${donorName(donor.donor)} ${WAIT_WORDS[donor.reason]}${donor.missing === undefined ? '' : ` (it does not offer ${donor.missing.join(', ')})`}`).join('; ');
  if (waiting.runnable_by === 0) {
    return {
      summary: `Queued for ${since}, and no known donor can ever run it as things stand: ${each}.`,
      reason: 'no_donor_can_run',
    };
  }
  const has = (reason: WaitReason) => waiting.donors.some((donor) => donor.reason === reason);
  const reason = has('ready') ? 'waiting_for_claim' : has('busy') ? 'donors_busy' : has('adapter_paused') ? 'donors_paused' : 'donors_offline';
  return { summary: `Queued for ${since}: ${each}.`, reason };
}

function running(status: JobStatus, since: string): Explained {
  const worker = status.worker;
  if (worker === undefined) return { summary: `Running for ${since}.`, reason: 'running' };
  // What the donor does before the work starts, as long as it is the last it said.
  const before = /(?:^|\n)nectary: (fetching inputs|pulling image [^\n]*)\n?$/.exec(worker.progress?.tail ?? '')?.[1];
  const parts = [before === undefined ? `Running on ${donorName(worker.donor)} for ${since}` : `Getting ready on ${donorName(worker.donor)} for ${since}: ${before}; the work has not started yet`];
  if (worker.quiet_ms !== undefined) parts.push(`last output ${duration(worker.quiet_ms)} ago`);
  if (worker.stalled) {
    return {
      summary: `${parts.join(', ')}. Stalled: it has printed nothing for that long. It keeps running; stop it or wait.`,
      reason: 'stalled',
    };
  }
  return { summary: `${parts.join(', ')}.`, reason: 'running' };
}

function failed(last: ReadResult | null, badResult: string | null, since: string): Explained {
  if (badResult !== null) {
    return { summary: `Failed ${since} ago; its result does not verify (${badResult}), so it is not shown.`, reason: badResult };
  }
  if (last === null || last.reason === undefined) return { summary: `Failed ${since} ago.`, reason: 'failed' };
  const message = last.message.trim().split('\n').at(-1)?.slice(0, 200) ?? '';
  const said = message === '' ? '' : ` Last words: ${message}`;
  const verb = last.status === 'refused' ? 'Refused by every donor that tried' : 'Failed';
  return { summary: `${verb} ${since} ago on ${donorName(last.donor)}: ${reasonWords(last.reason)}.${said}`, reason: last.reason };
}
