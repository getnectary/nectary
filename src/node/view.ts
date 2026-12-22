// What the node reads of a job, a follow-up and a result: the clear part, and nothing else. A
// sealed message and a clear one of before give the same view, so the rest of the node does not
// know which it carries. The sealed part is kept as it came and handed on unopened: the node has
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
  /** The donors the job is sealed for: no other can open it. Null for a job that is not sealed. */
  sealed_for: KeyId[] | null;
}

export interface FollowupView {
  job_id: string;
  project: KeyId;
  seq: number;
  prev_result: string;
  expires_at_ms: number;
  sealed: boolean;
}

export interface ResultView {
  job_id: string;
  job_sha256: string;
  seq: number;
  status: ResultStatus;
  /** Why it did not end `done`. */
  reason?: SealedReason;
  /** Hashes of the blobs the result's files are in, as the node stores them. */
  blobs: string[];
  sealed: boolean;
}

type Read<V> = { view: V; sha256: string; key: KeyId };

function wrongKind(what: string, opened: Opened): NectaryError {
  return new NectaryError('bad_request', `expected a ${what} envelope, got ${opened.kind}`);
}

/** Checks the envelope as `open` does. Throws `bad_request` if it is not a job. */
export function readJob(raw: unknown): Read<JobView> {
  const opened = open(raw);
  const { sha256, key } = opened;
  if (opened.kind === 'sealed_job') {
    const job = opened.payload;
    const { job_id, project, expires_at_ms, run, needs, donors, attempts } = job;
    const view: JobView = {
      job_id,
      project,
      expires_at_ms,
      run,
      needs,
      donors,
      attempts,
      blobs: job.blobs.map((blob) => blob.sha256),
      sealed_for: job.keys.map((wrap) => wrap.donor),
    };
    return { view, sha256, key };
  }
  if (opened.kind !== 'job') throw wrongKind('job', opened);
  const job = opened.payload;
  const { job_id, project, expires_at_ms, needs, donors, attempts } = job;
  const view: JobView = {
    job_id,
    project,
    expires_at_ms,
    run: job.run.kind === 'agent' ? { kind: 'agent', adapters: job.run.adapters } : { kind: 'command' },
    needs,
    donors,
    attempts,
    blobs: job.inputs.flatMap((input) => (input.kind === 'blob' || input.kind === 'archive' ? [input.sha256] : [])),
    sealed_for: null,
  };
  return { view, sha256, key };
}

export function readFollowup(raw: unknown): Read<FollowupView> {
  const opened = open(raw);
  if (opened.kind !== 'followup' && opened.kind !== 'sealed_followup') throw wrongKind('followup', opened);
  const { job_id, project, seq, prev_result, expires_at_ms } = opened.payload;
  const view = { job_id, project, seq, prev_result, expires_at_ms, sealed: opened.kind === 'sealed_followup' };
  return { view, sha256: opened.sha256, key: opened.key };
}

export function readResult(raw: unknown): Read<ResultView> {
  const opened = open(raw);
  const { sha256, key } = opened;
  if (opened.kind === 'sealed_result') {
    const { job_id, job_sha256, seq, status, reason, blobs } = opened.payload;
    return { view: { job_id, job_sha256, seq, status, reason, blobs: blobs.map((blob) => blob.sha256), sealed: true }, sha256, key };
  }
  if (opened.kind !== 'result') throw wrongKind('result', opened);
  const { job_id, job_sha256, seq, status, reason, files } = opened.payload;
  return { view: { job_id, job_sha256, seq, status, reason, blobs: files.map((file) => file.sha256), sealed: false }, sha256, key };
}
