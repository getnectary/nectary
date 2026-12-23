// One node: the project side and the donor side over one store, sharing the timers.

import { SUPPORTED_TYPES, type Envelope, type JobState } from '../protocol/index.ts';
import type { Clock, Random } from '../ports.ts';
import { Admission, type Admitted } from './admission.ts';
import { Conduct } from './conduct.ts';
import { EventFeed } from './events.ts';
import { HeldClaims } from './held-claims.ts';
import { Jobs } from './jobs.ts';
import { DEFAULT_LEASE_MS, Leases, type LeaseOptions } from './leases.ts';
import { Deadlines } from './lifecycle.ts';
import type { QuotaOptions } from './quota.ts';
import type { JobRecord, Store } from './store.ts';

/** How long a closed job stays before it is deleted for good. */
export const DEFAULT_RETENTION_MS = 7 * 24 * 3_600_000;
export const DEFAULT_PRUNE_EVERY_MS = 3_600_000;
/** How long a finished job may sit unchanged before the node closes it for a queen that never did. */
export const DEFAULT_IDLE_CLOSE_MS = 30 * 24 * 3_600_000;
/** States a job ends in that only a follow-up or a close moves on from. */
const FINISHED: readonly JobState[] = ['done', 'failed', 'lost', 'expired', 'cancelled'];

export interface NodeOptions extends LeaseOptions, QuotaOptions {
  retentionMs: number;
  pruneEveryMs: number;
  idleCloseMs: number;
  /** Told of what went wrong here and is tried again, for the node's log. */
  onProblem: (text: string) => void;
}

export class Node {
  readonly jobs: Jobs;
  readonly leases: Leases;
  /** The donors' claims, those that wait for a job included. */
  readonly claims: HeldClaims;
  readonly feed: EventFeed;
  /** What each key was refused and how its jobs came out, for whoever runs the node. */
  readonly conduct: Conduct;
  private readonly deadlines: Deadlines;
  private readonly admission = new Admission();
  private readonly leaseMs: number;
  private readonly retentionMs: number;
  private readonly pruneEveryMs: number;
  private readonly idleCloseMs: number;
  private readonly onProblem: (text: string) => void;
  private stopPruning: (() => void) | null = null;
  /** Blobs no job named at the last pass. */
  private unnamed = new Set<string>();

  private readonly store: Store;
  private readonly clock: Clock;

  constructor(
    store: Store,
    clock: Clock,
    random: Random,
    options: Partial<NodeOptions> = {},
  ) {
    this.store = store;
    this.clock = clock;
    this.leaseMs = options.leaseMs ?? DEFAULT_LEASE_MS;
    this.retentionMs = options.retentionMs ?? DEFAULT_RETENTION_MS;
    this.pruneEveryMs = options.pruneEveryMs ?? DEFAULT_PRUNE_EVERY_MS;
    this.idleCloseMs = options.idleCloseMs ?? DEFAULT_IDLE_CLOSE_MS;
    this.onProblem = options.onProblem ?? (() => undefined);
    this.conduct = new Conduct(clock);
    this.deadlines = new Deadlines(store, clock, this.onProblem, this.conduct);
    this.jobs = new Jobs(store, clock, this.deadlines, options, this.admission);
    this.leases = new Leases(store, clock, random, this.deadlines, options, this.admission, this.conduct);
    this.claims = new HeldClaims(store, clock, this.leases, this.admission, this.leaseMs, this.onProblem);
    this.deadlines.onQueued((job) => this.claims.queued(job));
    this.feed = new EventFeed(store, clock);
  }

  /**
   * For a node started over a store that already has jobs. Timers live in memory only, so without
   * this a restart would leave jobs waiting forever.
   *
   * A queued job's expiry is the project's own date: one that passed while the node was down
   * applies at once. A lease starts a full period again: its donor could not heartbeat a node that
   * was not there, and work must not be thrown away because the node restarted. A lease's hold
   * keeps its stored instant: a restart is no reason to let work run longer.
   *
   * A job that fails here does not keep the rest from their timers. One of a version this node does
   * not speak goes first, named: nothing can be done with it, and each look at the queue would fail on it.
   */
  recover(): void {
    this.dropUnspoken();
    for (const project of this.store.listProjects()) {
      for (const job of this.store.listJobs(project)) {
        this.attempt(`starting the timers of job ${job.job_id}`, () => {
          if (job.state === 'queued') this.deadlines.armQueue(job);
        });
        for (const lease of this.store.listLeases(project, job.job_id)) {
          if (lease.status === 'ended') continue;
          const renewed = { ...lease, deadline_ms: this.clock.nowMs() + this.leaseMs };
          // Armed even when it could not be stored: the timer is what the job depends on.
          this.attempt(`renewing the lease of job ${job.job_id}`, () => this.store.putLease(renewed));
          this.attempt(`starting the timers of job ${job.job_id}`, () => {
            this.deadlines.armLease(renewed);
            // Silence is measured from the last output, not from the restart: the flag stays right.
            this.deadlines.armStall(renewed);
            // Last: a hold that ran out while the node was down ends the lease and its other timers.
            this.deadlines.armHold(renewed);
          });
        }
      }
    }
  }

  private dropUnspoken(): void {
    for (const project of this.store.listProjects()) {
      for (const job of this.store.listJobs(project)) {
        if (SUPPORTED_TYPES.includes((job.envelope as Envelope).type)) continue;
        this.attempt(`taking out job ${job.job_id}`, () => this.store.deleteJob(project, job.job_id));
        this.onProblem(`job ${job.job_id} (${job.state}) is of a version this node does not speak: taken out, start it again`);
      }
    }
  }

  /**
   * The keys the node works for from now on. A project left out: its queued jobs are handed to nobody.
   * A donor left out: its leases end at once, as for one that went silent, so its jobs go to another.
   * What they had stays stored, for a key that comes back.
   */
  admit(admitted: Admitted): void {
    this.admission.set(admitted);
    this.conduct.admitted(admitted);
    for (const project of this.store.listProjects()) {
      for (const job of this.store.listJobs(project)) {
        for (const lease of this.store.listLeases(project, job.job_id)) {
          if (lease.status !== 'ended' && !this.admission.donor(lease.donor)) this.deadlines.endLease(lease.lease_id);
        }
      }
    }
    this.claims.admitted();
  }

  /** Whether it went through. What fails is said, and does not stop the work on the other jobs. */
  private attempt(what: string, fn: () => void): boolean {
    try {
      fn();
      return true;
    } catch (thrown) {
      this.onProblem(`${what}: ${thrown instanceof Error ? thrown.message : String(thrown)}`);
      return false;
    }
  }

  /**
   * Deletes the jobs closed more than the retention ago, one transaction each, so a pass cut short
   * leaves every job whole or gone. Their results and blobs went at close; this takes the rest.
   * Returns how many went.
   */
  prune(): number {
    this.closeIdle();
    this.attempt('deleting blobs no job names', () => this.dropUnnamedBlobs());
    const before = this.clock.nowMs() - this.retentionMs;
    let gone = 0;
    for (const project of this.store.listProjects()) {
      for (const job of this.store.listJobs(project)) {
        if (job.state !== 'closed' || closedAt(job) > before) continue;
        const deleted = this.attempt(`deleting job ${job.job_id}`, () =>
          this.store.transaction(() => {
            // Read again inside: a pass must never delete a job that changed since the list.
            const now = this.store.getJob(project, job.job_id);
            if (now !== null && now.state === 'closed' && closedAt(now) <= before) this.store.deleteJob(project, job.job_id);
          }),
        );
        if (deleted) gone += 1;
      }
    }
    return gone;
  }

  /**
   * Closes, as its queen would, every finished job unchanged for `idleCloseMs`: its results and
   * blobs go now, the rest at the prune `retentionMs` later. Returns the ids closed.
   */
  closeIdle(): string[] {
    const before = this.clock.nowMs() - this.idleCloseMs;
    const closed: string[] = [];
    for (const project of this.store.listProjects()) {
      for (const job of this.store.listJobs(project)) {
        if (!FINISHED.includes(job.state) || closedAt(job) > before) continue;
        // Through the same path as the queen's close: transition, leases ended, results dropped.
        if (this.attempt(`closing job ${job.job_id}`, () => void this.jobs.close(project, job.job_id))) closed.push(job.job_id);
      }
    }
    return closed;
  }

  /**
   * Deletes the blobs no job named at this pass nor at the one before: uploaded for a job that never
   * came. Two passes, so an upload on its way to its job or result is left alone; one deleted all
   * the same is asked for again with `missing_blobs`.
   */
  private dropUnnamedBlobs(): void {
    const named = new Set<string>();
    for (const project of this.store.listProjects()) {
      for (const job of this.store.listJobs(project)) {
        if (job.state !== 'closed') for (const sha256 of this.jobs.blobsNamedBy(job)) named.add(`${project} ${sha256}`);
      }
    }
    const unnamed = new Set<string>();
    for (const { project, sha256 } of this.store.listBlobs()) {
      const name = `${project} ${sha256}`;
      if (named.has(name)) continue;
      if (this.unnamed.has(name)) this.store.deleteBlob(project, sha256);
      else unnamed.add(name);
    }
    this.unnamed = unnamed;
  }

  /** A prune pass now and then every period, until `stop`. Safe to call twice. */
  startPruning(): () => void {
    if (this.stopPruning !== null) return this.stopPruning;
    let cancel: () => void = () => undefined;
    const tick = () => {
      this.attempt('pruning', () => void this.prune());
      cancel = this.clock.after(this.pruneEveryMs, tick);
    };
    tick();
    this.stopPruning = () => {
      cancel();
      this.stopPruning = null;
    };
    return this.stopPruning;
  }
}

/** When the job last changed state: for a closed one, when it was closed. */
function closedAt(job: JobRecord): number {
  return job.timeline.at(-1)?.at_ms ?? job.submitted_at_ms;
}
