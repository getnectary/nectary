// The life of a job, as one table. Node, worker and bridge all use this and nothing else to decide
// what a job may do next. No code outside this file may assign a job state directly.
//
// `transition(state, event)` is pure. Every (state, event) pair has a defined answer: a new state
// or a named error. test/protocol/states.test.ts prints the whole table; a change here must be
// repeated there on purpose.

import type { ErrorCode } from './errors.ts';

export const JOB_STATES = [
  'queued', // waiting for a worker
  'leased', // a worker holds it and has not started the work
  'running', // the worker reported that the work started
  'done', // a result with status done arrived; a follow-up may still come
  'failed', // the work ended without success; an agent job may still take a follow-up
  'lost', // the worker went silent and no attempts remain
  'expired', // nobody took it before its expiry
  'cancelled', // the queen cancelled it
  'closed', // the queen is finished with it; the node may delete it
] as const;
export type JobState = (typeof JOB_STATES)[number];

export const JOB_EVENTS = [
  'claim', // a worker took the job
  'started', // the worker began the work
  'result_done',
  'result_failed', // result with status failed or timeout
  'result_refused_retry', // the worker refused and another worker may try
  'result_refused_final', // the worker refused and nobody else may try
  'lease_expired_retry', // the worker went silent and another worker may try
  'lease_expired_final', // the worker went silent and nobody else may try
  'followup', // the queen sent more instructions for a job that ended done or failed
  'cancel',
  'queue_expired', // the job's own expiry passed while queued
  'close',
] as const;
export type JobEvent = (typeof JOB_EVENTS)[number];

/** States in which a job waits for nothing: no timer is needed to move it on. */
export const SETTLED_STATES: readonly JobState[] = ['done', 'failed', 'lost', 'expired', 'cancelled', 'closed'];

export function isSettled(state: JobState): boolean {
  return SETTLED_STATES.includes(state);
}

/**
 * The timer that guarantees a job leaves each waiting state. Whoever puts a job into one of these
 * states must also arm this deadline; that is why no job can stay stuck.
 */
export const DEADLINE_EVENT: Readonly<Record<'queued' | 'leased' | 'running', JobEvent>> = {
  queued: 'queue_expired',
  leased: 'lease_expired_final',
  running: 'lease_expired_final',
};

type Moves = Partial<Record<JobEvent, JobState>>;
type Refusals = Partial<Record<JobEvent, ErrorCode>>;

const whileHeld: Moves = {
  result_done: 'done',
  result_failed: 'failed',
  result_refused_retry: 'queued',
  result_refused_final: 'failed',
  lease_expired_retry: 'queued',
  lease_expired_final: 'lost',
  cancel: 'cancelled',
};

const MOVES: Record<JobState, Moves> = {
  queued: { claim: 'leased', cancel: 'cancelled', queue_expired: 'expired' },
  leased: { ...whileHeld, started: 'running' },
  running: { ...whileHeld, started: 'running' },
  done: { followup: 'leased', close: 'closed' },
  failed: { followup: 'leased', close: 'closed' },
  // A result that arrives after the lease ran out is still worth having.
  lost: { result_done: 'done', result_failed: 'failed', result_refused_final: 'failed', close: 'closed' },
  expired: { queue_expired: 'expired', close: 'closed' },
  cancelled: { cancel: 'cancelled', close: 'closed' },
  closed: { close: 'closed' },
};

/** Errors that are more precise than the default `state_conflict`. */
const fromFormerHolder: Refusals = {
  started: 'lease_expired',
  result_done: 'lease_expired',
  result_failed: 'lease_expired',
  result_refused_retry: 'lease_expired',
  result_refused_final: 'lease_expired',
};

const REFUSALS: Partial<Record<JobState, Refusals>> = {
  // The job went back to the queue: whoever still reports on it lost the lease.
  queued: fromFormerHolder,
  lost: { started: 'lease_expired', result_refused_retry: 'lease_expired' },
  cancelled: fromFormerHolder,
};

export type Transition = { ok: true; state: JobState } | { ok: false; code: ErrorCode };

export function transition(state: JobState, event: JobEvent): Transition {
  const next = MOVES[state][event];
  if (next !== undefined) return { ok: true, state: next };
  return { ok: false, code: REFUSALS[state]?.[event] ?? 'state_conflict' };
}
