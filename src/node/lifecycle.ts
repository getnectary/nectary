// The one place where the node changes a job's state, and the timers that make sure no job waits
// forever. Everything that moves a job (submit, cancel, claim, expiry, results) comes through
// `applyEvent`, so the timeline and the event list can never disagree with the state.

import { NectaryError, transition, type JobEvent, type SealedReason } from '../protocol/index.ts';
import type { Clock } from '../ports.ts';
import { Conduct } from './conduct.ts';
import type { JobRecord, LeaseRecord, Store } from './store.ts';
import { readJob, type JobView } from './view.ts';

/**
 * Applies `event` to the job through `transition` and stores the outcome together with its event.
 * Throws the code `transition` gives, with `details.state`, when the event is not allowed.
 *
 * An event that leaves the job where it is (cancel of a cancelled job, a second `started`) changes
 * nothing and records nothing: that is what makes repeating it safe.
 */
export function applyEvent(store: Store, clock: Clock, job: JobRecord, event: JobEvent): JobRecord {
  const outcome = transition(job.state, event);
  if (!outcome.ok) {
    throw new NectaryError(outcome.code, `${event} is not allowed while the job is ${job.state}`, {
      details: { state: job.state },
    });
  }
  if (outcome.state === job.state) return job;

  const at_ms = clock.nowMs();
  const from = job.state;
  const next: JobRecord = {
    ...job,
    state: outcome.state,
    timeline: [...job.timeline, { at_ms, event, from, to: outcome.state }],
  };
  store.transaction(() => {
    store.putJob(next);
    store.appendEvent(job.project, { at_ms, job_id: job.job_id, kind: 'state', event, from, to: outcome.state });
  });
  return next;
}

/**
 * Whether another donor may still try the job. Never after a follow-up: the workspace it continues
 * exists only with the donor that had it.
 */
export function mayRetry(store: Store, job: JobRecord): boolean {
  return job.attempts_used < jobPayload(job).attempts && store.listFollowups(job.project, job.job_id).length === 0;
}

/**
 * Reasons of a `failed` result that say the agent CLI could not reach its model: nothing is wrong with
 * the job, so it goes back to the queue, as one whose donor was lost does.
 */
export const CLI_OUT_REASONS: readonly SealedReason[] = ['provider_rate_limited', 'cli_not_logged_in'];

/** Most characters of job payloads kept read, all together. */
const MAX_READ_CHARS = 64 * 1024 * 1024;
const read = new Map<string, { payload: JobView; chars: number }>();
let readChars = 0;

/**
 * What the node reads of the job's own message. Stored envelopes were verified on the way in, so each is opened once and kept
 * by its hash: a node with a thousand jobs reads them all at every claim. Not to be changed by callers.
 */
export function jobPayload(job: JobRecord): JobView {
  const known = read.get(job.sha256);
  if (known !== undefined) return known.payload;
  const opened = readJob(job.envelope);
  const chars = job.envelope.payload.length;
  // Under the hash of what was read, not the one the record claims.
  read.set(opened.sha256, { payload: opened.view, chars });
  readChars += chars;
  for (const [sha256, oldest] of read) {
    if (readChars <= MAX_READ_CHARS) break;
    read.delete(sha256);
    readChars -= oldest.chars;
  }
  return opened.view;
}

/** How long after a timer's work threw (a full disk, say) it is tried again. */
export const RETRY_FAULT_MS = 10_000;

/**
 * The timers behind every waiting state: a queued job's expiry and a lease's deadline. Each timer
 * is kept by name so it can be cancelled when the job leaves that state, and arming a deadline
 * that has already passed applies it at once (a node that restarts late catches up this way).
 */
export class Deadlines {
  private readonly timers = new Map<string, () => void>();
  /** Deadlines whose work threw and has not gone through since: said once, not at every try. */
  private readonly failing = new Set<string>();
  private readonly listeners: Array<(job: JobRecord) => void> = [];

  private readonly store: Store;
  private readonly clock: Clock;
  private readonly onProblem: (text: string) => void;
  private readonly conduct: Conduct;

  constructor(store: Store, clock: Clock, onProblem: (text: string) => void = () => undefined, conduct: Conduct = new Conduct(clock)) {
    this.conduct = conduct;
    this.store = store;
    this.clock = clock;
    this.onProblem = onProblem;
  }

  /** Every way into the queue comes through here, for the job's expiry: so this is also where it is told. */
  armQueue(job: JobRecord): void {
    this.arm(queueKey(job), jobPayload(job).expires_at_ms, () => this.queueDue(job));
    for (const listener of this.listeners) listener(job);
  }

  /** Told of each job that enters the queue, once it is stored there. */
  onQueued(listener: (job: JobRecord) => void): void {
    this.listeners.push(listener);
  }

  disarmQueue(job: JobRecord): void {
    this.disarm(queueKey(job));
  }

  armLease(lease: LeaseRecord): void {
    this.arm(leaseKey(lease.lease_id), lease.deadline_ms, () => this.leaseDue(lease.lease_id));
  }

  /** The lease ends now, as if its donor had gone silent for a whole period, but not held against it. */
  endLease(leaseId: string): void {
    this.arm(leaseKey(leaseId), this.clock.nowMs(), () => this.leaseDue(leaseId, false));
  }

  /** Ends the lease's timers: its deadline, its stall watch and its hold. */
  disarmLease(leaseId: string): void {
    this.disarm(leaseKey(leaseId));
    this.disarmStall(leaseId);
    this.disarmHold(leaseId);
  }

  /**
   * The node's own end to the work, for a donor that does not enforce `max_wall_s`: one that beats
   * forever keeps its lease alive, so only this ends it. Armed from the stored instant, so a
   * restart never gives the work more time.
   */
  armHold(lease: LeaseRecord): void {
    if (lease.hold_until_ms === null || lease.status !== 'active') return;
    this.arm(holdKey(lease.lease_id), lease.hold_until_ms, () => this.holdDue(lease.lease_id));
  }

  disarmHold(leaseId: string): void {
    this.disarm(holdKey(leaseId));
  }

  /**
   * Watches for silence: due once the work has printed nothing for the job's `stall_s`. Armed
   * again on every beat that moves `output_at_ms`, so it fires only after a full quiet period.
   */
  armStall(lease: LeaseRecord): void {
    if (lease.output_at_ms === null || lease.status !== 'active') return;
    const job = this.store.getJob(lease.project, lease.job_id);
    if (job === null) return;
    const atMs = lease.output_at_ms + stallMs(job);
    this.arm(stallKey(lease.lease_id), atMs, () => this.stallDue(lease.lease_id));
  }

  disarmStall(leaseId: string): void {
    this.disarm(stallKey(leaseId));
  }

  private arm(name: string, atMs: number, due: () => void): void {
    this.disarm(name);
    const delay = atMs - this.clock.nowMs();
    if (delay <= 0) this.apply(name, due);
    else this.applyIn(delay, name, due);
  }

  private applyIn(delayMs: number, name: string, due: () => void): void {
    const cancel = this.clock.after(delayMs, () => {
      this.timers.delete(name);
      this.apply(name, due);
    });
    this.timers.set(name, cancel);
  }

  /**
   * A deadline that could not be stored is applied later, not lost: without it the job would wait
   * for ever. A new deadline set under the same name meanwhile takes its place.
   */
  private apply(name: string, due: () => void): void {
    try {
      due();
      this.failing.delete(name);
    } catch (thrown) {
      if (!this.failing.has(name)) {
        this.onProblem(`deadline of ${name}, tried again every ${RETRY_FAULT_MS / 1000} s: ${thrown instanceof Error ? thrown.message : String(thrown)}`);
      }
      this.failing.add(name);
      this.applyIn(RETRY_FAULT_MS, name, due);
    }
  }

  private disarm(name: string): void {
    this.failing.delete(name);
    this.timers.get(name)?.();
    this.timers.delete(name);
  }

  private queueDue(job: JobRecord): void {
    const current = this.store.getJob(job.project, job.job_id);
    if (current?.state === 'queued') applyEvent(this.store, this.clock, current, 'queue_expired');
  }

  /** Flags the stall once. The job state is left alone: a quiet job may still be working. */
  private stallDue(leaseId: string): void {
    const lease = this.store.getLease(leaseId);
    const outputAt = lease?.output_at_ms ?? null;
    if (lease === null || lease.status !== 'active' || lease.stalled || outputAt === null) return;
    const job = this.store.getJob(lease.project, lease.job_id);
    if (job?.state !== 'running') return;
    const at_ms = this.clock.nowMs();
    this.store.transaction(() => {
      this.store.putLease({ ...lease, stalled: true });
      this.store.appendEvent(lease.project, {
        at_ms,
        job_id: lease.job_id,
        kind: 'stalled',
        donor: lease.donor,
        quiet_ms: at_ms - outputAt,
      });
    });
  }

  /**
   * The work overran. It is lost, never requeued: work that ran past its limit on one donor would
   * most likely do the same on the next, and running it twice is what the node must not do. A
   * result that still arrives is taken as a late one.
   */
  private holdDue(leaseId: string): void {
    const lease = this.store.getLease(leaseId);
    if (lease === null || lease.status !== 'active') return;
    const job = this.store.getJob(lease.project, lease.job_id);
    this.store.transaction(() => {
      this.store.putLease({ ...lease, status: 'ended', hold_until_ms: null });
      if (job === null || (job.state !== 'leased' && job.state !== 'running')) return;
      applyEvent(this.store, this.clock, job, 'lease_expired_final');
    });
    // Only once stored: a write that failed must leave the lease its other timers.
    this.disarmLease(leaseId);
    this.conduct.count(lease.donor, 'overran');
  }

  /**
   * The donor went silent. While it was doing the work, the job goes back to the queue while
   * attempts remain, else it is lost. While it only kept a finished job's workspace, the job stays
   * as it is and a later follow-up finds no donor. Once a job has had a follow-up only this donor
   * has its workspace, so the job is lost and never requeued.
   */
  private leaseDue(leaseId: string, silent = true): void {
    const lease = this.store.getLease(leaseId);
    if (lease === null || lease.status === 'ended') return;
    const job = this.store.getJob(lease.project, lease.job_id);
    const next = this.store.transaction(() => {
      this.store.putLease({ ...lease, status: 'ended', hold_until_ms: null });
      if (lease.status === 'idle') return null;
      if (job === null || (job.state !== 'leased' && job.state !== 'running')) return null;
      const event = mayRetry(this.store, job) ? 'lease_expired_retry' : 'lease_expired_final';
      return applyEvent(this.store, this.clock, job, event);
    });
    this.disarmStall(leaseId);
    this.disarmHold(leaseId);
    if (silent && lease.status === 'active') this.conduct.count(lease.donor, 'lease_ran_out');
    if (next?.state === 'queued') this.armQueue(next);
  }
}

/** How long the job's work may print nothing before it is flagged. */
export function stallMs(job: JobRecord): number {
  return jobPayload(job).needs.stall_s * 1000;
}

/** Until when work that starts now may hold its lease: `max_wall_s`, plus one lease period of slack. */
export function holdUntil(job: JobRecord, nowMs: number, leaseMs: number): number {
  return nowMs + jobPayload(job).needs.max_wall_s * 1000 + leaseMs;
}

function holdKey(leaseId: string): string {
  return `hold ${leaseId}`;
}

function stallKey(leaseId: string): string {
  return `stall ${leaseId}`;
}

function queueKey(job: JobRecord): string {
  return `queue ${job.project} ${job.job_id}`;
}

function leaseKey(leaseId: string): string {
  return `lease ${leaseId}`;
}
