// What the node reads of a job, a follow-up and a result: the clear part, and nothing else. The sealed part is kept as it came and handed on unopened: the node has
// no key for it.

import { NectaryError, open, type KeyId, type Opened, type ResultStatus, type SealedJob, type SealedReason } from '../protocol/index.ts';

export interface JobView {
  job_id: string;
  project: KeyId;
  expires_at_ms: number;
  run: { kind: 'agent'; adapters: string[] } | { kind: 'command' };
  needs: SealedJob['needs'];
  donors: SealedJob['donors'];
  attempts: number;
  /** Hashes of the blobs the job's inputs are in, as the node stores them. */
  blobs: string[];
  /** Of those together, by the sizes the job says. */
  blob_bytes: number;
  /** The donors the job is sealed for: no other can open it. */
  sealed_for: KeyId[];
}

export interface FollowupView {
  job_id: string;
  project: KeyId;
  seq: number;
  prev_result: string;
  expires_at_ms: number;
}

export interface ResultView {
  job_id: string;
  job_sha256: string;
  seq: number;
  status: ResultStatus;
  /** Why it did not end `done`. */
  reason?: SealedReason;
  /** The work itself began, by the time the donor says it ran: a job refused, or that failed before that, left nothing. */
  ran: boolean;
  /** Hashes of the blobs the result's files are in, as the node stores them. */
  blobs: string[];
  /** Of those together, by the sizes the result says. */
  blob_bytes: number;
}

type Read<V> = { view: V; sha256: string; key: KeyId };

function wrongKind(what: string, opened: Opened): NectaryError {
  return new NectaryError('bad_request', `expected a ${what} envelope, got ${opened.kind}`);
}

const sizeOf = (blobs: ReadonlyArray<{ size: number }>): number => blobs.reduce((sum, { size }) => sum + size, 0);

/** Checks the envelope as `open` does. Throws `bad_request` if it is not a job. */
export function readJob(raw: unknown): Read<JobView> {
  const opened = open(raw);
  if (opened.kind !== 'sealed_job') throw wrongKind('job', opened);
  const { job_id, project, expires_at_ms, run, needs, donors, attempts, blobs, keys } = opened.payload;
  const view: JobView = {
    job_id,
    project,
    expires_at_ms,
    run,
    needs,
    donors,
    attempts,
    blobs: blobs.map((blob) => blob.sha256),
    blob_bytes: sizeOf(blobs),
    sealed_for: keys.map((wrap) => wrap.donor),
  };
  return { view, sha256: opened.sha256, key: opened.key };
}

export function readFollowup(raw: unknown): Read<FollowupView> {
  const opened = open(raw);
  if (opened.kind !== 'sealed_followup') throw wrongKind('followup', opened);
  const { job_id, project, seq, prev_result, expires_at_ms } = opened.payload;
  return { view: { job_id, project, seq, prev_result, expires_at_ms }, sha256: opened.sha256, key: opened.key };
}

export function readResult(raw: unknown): Read<ResultView> {
  const opened = open(raw);
  if (opened.kind !== 'sealed_result') throw wrongKind('result', opened);
  const { job_id, job_sha256, seq, status, reason, timings, blobs } = opened.payload;
  return { view: { job_id, job_sha256, seq, status, reason, ran: timings.run_ms !== undefined, blobs: blobs.map((blob) => blob.sha256), blob_bytes: sizeOf(blobs) }, sha256: opened.sha256, key: opened.key };
}

/**
 * Whether an agent job that ended so leaves a folder worth going on in. An error alone never costs what the agent had
 * written: only work that never began has nothing there, and a follow-up always has what the turns before it left.
 * `cancelled`: the donor stopped working for the project, and dropped the folder itself.
 */
export function leavesFolder({ status, reason, seq, ran }: Pick<ResultView, 'status' | 'seq' | 'ran'> & { reason?: string | undefined }): boolean {
  if (reason === 'cancelled') return false;
  return status === 'done' || seq > 0 || (ran && status !== 'refused');
}
