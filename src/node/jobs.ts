// The queen side of the node: submit, status, follow-up, cancel, close, results, blobs, workers.

import {
  assertNotExpired,
  NectaryError,
  openAs,
  transition,
  type Envelope,
  type JobState,
  type KeyId,
  type SealedReason,
} from '../protocol/index.ts';
import type { Clock } from '../ports.ts';
import { Admission } from './admission.ts';
import { DEFAULT_LEASE_MS, type LeaseOptions } from './leases.ts';
import { applyEvent, Deadlines, holdUntil, jobPayload, stallMs } from './lifecycle.ts';
import { reachOf, setupsOf, waiting, type Waiting } from './matching.ts';
import { DEFAULT_MAX_KEPT_JOBS, DEFAULT_MAX_OPEN_JOBS, DEFAULT_MAX_QUEEN_BYTES, queenBytes, queenIntake, takeIn, type BlobIntake, type QuotaOptions } from './quota.ts';
import type { Body, Pieces } from './blob.ts';
import type { JobRecord, LeaseRecord, ResultRecord, Store, TimelineEntry } from './store.ts';
import { leavesFolder, readFollowup, readJob, readResult } from './view.ts';
import type { CheckedOffer } from './wire.ts';
import type { Progress } from './wire.ts';

export interface SubmitAnswer {
  job_id: string;
  sha256: string;
}

export interface StateAnswer {
  job_id: string;
  state: JobState;
}

export interface FollowupAnswer {
  job_id: string;
  seq: number;
  sha256: string;
}

export interface JobStatus {
  job_id: string;
  state: JobState;
  /** When the job entered its current state. */
  since_ms: number;
  in_state_ms: number;
  attempts_used: number;
  timeline: TimelineEntry[];
  /** Queued only: why each known worker has not taken it. */
  waiting?: Waiting;
  /** Leased or running: who has it and what it last said. Ended and not closed: who had it last, and what that one last said. */
  worker?: JobWorker;
  /**
   * An agent job that ended with something in its folder: which worker keeps it for a follow-up, and until about when, by
   * the node's clock. `until_ms` null: the worker has not said. Null: no worker keeps it any more.
   */
  kept?: Kept | null;
}

export interface Kept {
  worker: KeyId;
  until_ms: number | null;
}

export interface JobWorker {
  worker: KeyId;
  /** Null until the worker's first heartbeat on this lease. */
  last_beat_ms: number | null;
  progress: Progress | null;
  /** Running and printed nothing for the job's `stall_s`. The job keeps running: the queen decides. */
  stalled: boolean;
  /** How long since the work last printed something; absent before it started. */
  quiet_ms?: number;
  /** The latest the work may run: past it the node ends the lease and the job is lost. */
  hold_until_ms: number | null;
}

/** What whoever runs the node is told of a job besides its status: from the clear part of what was sent, and no more. */
export interface JobOutline {
  /** Who has it, or had it last. Missing when no worker ever took it. */
  worker?: KeyId;
  /** The job and its inputs, sealed as they came. */
  sent_bytes: number;
  /** Its results and their files, sealed as they came: those the node still keeps. */
  back_bytes: number;
  /** Why the last result is not `done`. */
  reason?: SealedReason;
}

/** A worker that accepted the queen, as the queen may see it. */
export interface WorkerInfo {
  worker: KeyId;
  /** Heard from within a lease period. */
  online: boolean;
  last_seen_ms: number;
  free_slots: number;
  kinds: Array<'agent' | 'command'>;
  adapters: string[];
  /** Agent CLIs it has but leaves out for now, and why; with `models`, only those of the CLI. */
  paused: Array<{ adapter: string; why: 'rate_limited' | 'not_logged_in'; until_ms: number | null; models?: string[] }>;
  /** What the worker gives one job. */
  resources?: CheckedOffer['resources'];
  /** What agents may run without asking for this queen. Absent: the worker does not say. */
  agent_tools?: string[];
  /** The models of each agent CLI, as the worker declares them, in the form it sent: a name, or a list. */
  models?: Record<string, string | string[]>;
  /** This queen's `command` jobs may name any public image there. */
  any_image?: true;
  /** It runs the setup a `command` job of this queen brings: `any` of them, or `ask`, once its owner has read it and said yes. */
  setup?: 'any' | 'ask';
  /** Its agents get the context a job brings. Absent: the worker is of before, and would run one without saying so. */
  context?: true;
  /** A job in Docker there finds again the folders it names in `needs.caches`. Absent: it runs without them. */
  caches?: true;
  /** A job in Docker there gets a Docker daemon of its own when it asks for one in `needs.docker`. Absent: such a job is not handed to it. */
  docker?: true;
  /** What its default image carries, as it declares it. */
  image_notes?: string;
  /** The most a job may ask for there, in `needs.max_wall_s` and `needs.max_out_bytes`. Absent: the worker does not say. */
  limits?: { max_wall_s: number; max_out_bytes: number };
  /** The hosts a job may reach from there; a job that needs another does not go to it. */
  egress: 'any' | string[];
  /** The names of the variables this queen's `command` jobs find there: lent by its owner, their values never leave it. */
  env?: string[];
}

/** What a queen takes of the node, each with the most it may. */
export interface QueenUsage {
  open_jobs: number;
  max_open_jobs: number;
  kept_jobs: number;
  max_kept_jobs: number;
  bytes: number;
  max_bytes: number;
}

export const UNFINISHED: readonly JobState[] = ['queued', 'leased', 'running'];
/** Over, with its results still there. */
const ENDED: readonly JobState[] = ['done', 'failed', 'lost', 'cancelled', 'expired'];

export class Jobs {
  private readonly leaseMs: number;
  private readonly maxOpenJobs: number;
  private readonly maxKeptJobs: number;
  private readonly maxQueenBytes: number;
  private readonly maxNodeBytes: number;

  private readonly store: Store;
  private readonly clock: Clock;
  private readonly deadlines: Deadlines;
  private readonly admission: Admission;

  constructor(
    store: Store,
    clock: Clock,
    deadlines: Deadlines = new Deadlines(store, clock),
    options: Partial<LeaseOptions & QuotaOptions> = {},
    admission: Admission = new Admission(),
  ) {
    this.admission = admission;
    this.store = store;
    this.clock = clock;
    this.deadlines = deadlines;
    this.leaseMs = options.leaseMs ?? DEFAULT_LEASE_MS;
    this.maxOpenJobs = options.maxOpenJobs ?? DEFAULT_MAX_OPEN_JOBS;
    this.maxKeptJobs = options.maxKeptJobs ?? DEFAULT_MAX_KEPT_JOBS;
    this.maxQueenBytes = options.maxQueenBytes ?? DEFAULT_MAX_QUEEN_BYTES;
    this.maxNodeBytes = options.maxNodeBytes ?? Infinity;
  }

  submit(raw: unknown): SubmitAnswer {
    const { view: payload, sha256 } = readJob(raw);
    // Only the four checked fields are kept. Anything else on the object was never verified and
    // would otherwise be stored and handed on to workers.
    const { type, payload: body, key, sig } = raw as Envelope;
    const envelope: Envelope = { type, payload: body, key, sig };
    const answer = { job_id: payload.job_id, sha256 };

    // Looked up before the expiry check, so repeating an accepted submit gets the first answer
    // even after the envelope has expired.
    const existing = this.store.getJob(payload.queen, payload.job_id);
    if (existing !== null) {
      if (existing.sha256 === sha256) return answer;
      throw new NectaryError('state_conflict', 'a different job with this job_id was already submitted', {
        details: { state: existing.state },
      });
    }

    assertNotExpired(payload.expires_at_ms, this.clock.nowMs());
    // Refused here rather than on a worker, where it would fail anyway and use up an attempt.
    const missing = payload.blobs.filter((hash) => this.store.openBlob(payload.queen, hash) === null);
    if (missing.length > 0) {
      throw new NectaryError('missing_blobs', 'upload these blobs before the job', { details: { sha256: missing } });
    }
    const open = this.store.countJobs(payload.queen, UNFINISHED);
    if (open >= this.maxOpenJobs) {
      throw new NectaryError('quota_exceeded', `the queen has ${open} jobs waiting or running, the most this node takes`, {
        details: { limit: this.maxOpenJobs },
      });
    }
    const kept = this.store.countJobs(payload.queen);
    if (kept >= this.maxKeptJobs) {
      throw new NectaryError('quota_exceeded', `the node keeps ${kept} jobs of this queen, the most it takes: close those that are done with, and a closed one goes some days later`, {
        details: { limit: this.maxKeptJobs },
      });
    }
    const job: JobRecord = {
      queen: payload.queen,
      job_id: payload.job_id,
      envelope,
      sha256,
      state: 'queued',
      submitted_at_ms: this.clock.nowMs(),
      attempts_used: 0,
      timeline: [],
    };
    this.store.transaction(() => {
      this.store.putJob(job);
      // An input a worker happened to store first is the queen's now: it names it.
      this.store.settleBlobs(job.queen, this.blobsNamedBy(job));
      this.store.appendEvent(job.queen, { at_ms: job.submitted_at_ms, job_id: job.job_id, kind: 'submitted' });
    });
    this.armQueueDeadline(job);
    return answer;
  }

  /**
   * Makes the job expire at its own `expires_at_ms` if it is still queued then. Whoever puts a job
   * back in the queue must call this again: the timer set at submit may have fired while the job
   * was leased, and a queued job without a deadline could wait forever.
   */
  armQueueDeadline(job: JobRecord): void {
    this.deadlines.armQueue(job);
  }

  status(queen: KeyId, jobId: string): JobStatus {
    const job = this.mustGet(queen, jobId);
    const since_ms = job.timeline.at(-1)?.at_ms ?? job.submitted_at_ms;
    const status: JobStatus = {
      job_id: job.job_id,
      state: job.state,
      since_ms,
      in_state_ms: this.clock.nowMs() - since_ms,
      attempts_used: job.attempts_used,
      timeline: job.timeline,
    };
    if (job.state === 'queued') {
      // A worker silent for a lease period would have lost a lease too: the same yardstick.
      status.waiting = waiting(this.store, job, jobPayload(job), this.clock.nowMs(), this.leaseMs, this.admission);
    }
    if (job.state === 'leased' || job.state === 'running') {
      const lease = this.store.listLeases(queen, jobId).find((candidate) => candidate.status === 'active');
      if (lease !== undefined) status.worker = this.worker(job, lease);
    }
    if (ENDED.includes(job.state)) {
      // What the work last printed is asked for after it ends too: a short job is over before anyone looks.
      const last = this.store.listLeases(queen, jobId).findLast((candidate) => candidate.progress !== null);
      if (last !== undefined) status.worker = this.worker(job, last);
    }
    if (this.leftFolder(job)) {
      const lease = this.keeper(job);
      status.kept = lease === undefined ? null : { worker: lease.worker, until_ms: keptUntil(job, lease) };
    }
    return status;
  }

  outline(queen: KeyId, jobId: string): JobOutline {
    const job = this.mustGet(queen, jobId);
    const worker = this.store.listLeases(queen, jobId).reduce<LeaseRecord | null>((last, lease) => (last === null || lease.attempt > last.attempt ? lease : last), null)?.worker;
    const last = this.latestResult(job);
    const reason = last === null ? undefined : readResult(last.envelope).view.reason;
    return {
      ...(worker === undefined ? {} : { worker }),
      sent_bytes: job.envelope.payload.length + jobPayload(job).blob_bytes,
      back_bytes: this.store.listResults(queen, jobId).reduce((sum, { envelope }) => sum + envelope.payload.length + readResult(envelope).view.blob_bytes, 0),
      ...(reason === undefined ? {} : { reason }),
    };
  }

  /** Whether the job ended with a folder a follow-up could go on in, kept or not by now. */
  private leftFolder(job: JobRecord): boolean {
    if ((job.state !== 'done' && job.state !== 'failed') || jobPayload(job).run.kind !== 'agent') return false;
    const last = this.latestResult(job);
    return last !== null && leavesFolder(readResult(last.envelope).view);
  }

  /** The lease of the worker that still keeps the job's folder. One past the time it said has dropped it, though its lease has not run out yet. */
  private keeper(job: JobRecord): LeaseRecord | undefined {
    const lease = this.store.listLeases(job.queen, job.job_id).find((candidate) => candidate.status === 'idle');
    if (lease === undefined) return undefined;
    const until = keptUntil(job, lease);
    return until !== null && until <= this.clock.nowMs() ? undefined : lease;
  }

  /** The one of the highest seq, and among those of the latest lease: a job that went back to the queue has one of each worker that tried. */
  private latestResult(job: JobRecord): ResultRecord | null {
    const attempts = new Map(this.store.listLeases(job.queen, job.job_id).map((lease) => [lease.lease_id, lease.attempt]));
    const attemptOf = (result: ResultRecord): number => attempts.get(result.lease_id) ?? 0;
    return this.store
      .listResults(job.queen, job.job_id)
      .reduce<ResultRecord | null>((best, result) => (best === null || result.seq > best.seq || (result.seq === best.seq && attemptOf(result) > attemptOf(best)) ? result : best), null);
  }

  /**
   * More instructions for an agent job that ended, done or failed, for the worker that still keeps its workspace. The
   * checks run in a fixed order and none of them writes, so a refused follow-up leaves no trace.
   */
  followup(raw: unknown): FollowupAnswer {
    const { view: payload, sha256 } = readFollowup(raw);
    const job = this.mustGet(payload.queen, payload.job_id);
    const answer = { job_id: job.job_id, seq: payload.seq, sha256 };

    const earlier = this.store.listFollowups(job.queen, job.job_id).find((followup) => followup.seq === payload.seq);
    if (earlier !== undefined) {
      if (earlier.sha256 === sha256) return answer;
      throw new NectaryError('state_conflict', 'another follow-up was already accepted with this seq', {
        details: { state: job.state },
      });
    }

    assertNotExpired(payload.expires_at_ms, this.clock.nowMs());
    if (jobPayload(job).run.kind !== 'agent') {
      throw new NectaryError('state_conflict', 'only an agent job can take a follow-up', { details: { state: job.state } });
    }
    const allowed = transition(job.state, 'followup');
    if (!allowed.ok) {
      throw new NectaryError(allowed.code, `a follow-up is not allowed while the job is ${job.state}`, {
        details: { state: job.state },
      });
    }

    const last = this.latestResult(job);
    if (last === null || payload.seq !== last.seq + 1 || payload.prev_result !== last.sha256) {
      throw new NectaryError('state_conflict', 'the follow-up does not continue from the latest result', {
        details: { state: job.state, seq: last === null ? null : last.seq + 1, prev_result: last?.sha256 ?? null },
      });
    }

    const lease = this.keeper(job);
    if (lease === undefined) {
      throw new NectaryError('worker_lost', 'no worker keeps this job\'s workspace any more; start a new job', {
        details: { state: job.state },
      });
    }

    const { type, payload: body, key, sig } = raw as Envelope;
    const envelope: Envelope = { type, payload: body, key, sig };
    const renewed = {
      ...lease,
      status: 'active' as const,
      deadline_ms: this.clock.nowMs() + this.leaseMs,
      hold_until_ms: holdUntil(job, this.clock.nowMs(), this.leaseMs),
      pending: [...lease.pending, { sha256, envelope }],
    };
    this.store.transaction(() => {
      applyEvent(this.store, this.clock, job, 'followup');
      this.store.putLease(renewed);
      this.store.putFollowup({ queen: job.queen, job_id: job.job_id, seq: payload.seq, envelope, sha256 });
    });
    this.deadlines.armLease(renewed);
    this.deadlines.armHold(renewed);
    return answer;
  }

  /**
   * A held job's lease ends at once, so no timer is left for a cancelled job. The signed cancel
   * stays pending on that lease: the worker gets it on its next heartbeats until it acknowledges
   * it, and can check for itself that the queen asked.
   */
  cancel(raw: unknown): StateAnswer {
    const { payload, sha256 } = openAs('cancel', raw);
    const { type, payload: body, key, sig } = raw as Envelope;
    const before = this.mustGet(payload.queen, payload.job_id);
    const ended: string[] = [];
    const job = this.store.transaction(() => {
      const next = applyEvent(this.store, this.clock, before, 'cancel');
      if (next.state === before.state) return next;
      for (const lease of this.store.listLeases(next.queen, next.job_id)) {
        if (lease.status === 'ended') continue;
        const delivery = { sha256, envelope: { type, payload: body, key, sig } };
        this.store.putLease({ ...lease, status: 'ended', hold_until_ms: null, pending: [...lease.pending, delivery] });
        ended.push(lease.lease_id);
      }
      return next;
    });
    this.deadlines.disarmQueue(job);
    for (const leaseId of ended) this.deadlines.disarmLease(leaseId);
    return { job_id: job.job_id, state: job.state };
  }

  /**
   * Ends the lease of a worker that still keeps the workspace: its next heartbeat is answered
   * `lease_expired`, which tells it to drop the workspace. Nothing still waiting for a worker is
   * delivered any more: a closed job asks for no work. Deletes the job's results and the blobs
   * only it names; the job record stays, so `status` still answers.
   */
  close(queen: KeyId, jobId: string): StateAnswer {
    const before = this.mustGet(queen, jobId);
    const ended: string[] = [];
    const job = this.store.transaction(() => {
      const next = applyEvent(this.store, this.clock, before, 'close');
      if (next.state === before.state) return next;
      for (const lease of this.store.listLeases(next.queen, next.job_id)) {
        if (lease.status === 'ended' && lease.pending.length === 0) continue;
        this.store.putLease({ ...lease, status: 'ended', hold_until_ms: null, pending: [] });
        ended.push(lease.lease_id);
      }
      const stillNamed = new Set(
        this.store
          .listJobs(queen)
          .filter((other) => other.job_id !== jobId && other.state !== 'closed')
          .flatMap((other) => this.blobsNamedBy(other)),
      );
      const ours = this.blobsNamedBy(next);
      this.store.deleteResults(queen, jobId);
      for (const hash of ours) if (!stillNamed.has(hash)) this.store.deleteBlob(queen, hash);
      return next;
    });
    for (const leaseId of ended) this.deadlines.disarmLease(leaseId);
    return { job_id: job.job_id, state: job.state };
  }

  /** The job's stored results, signed by their workers, in the order they arrived. */
  results(queen: KeyId, jobId: string): Envelope[] {
    this.mustGet(queen, jobId);
    return this.store.listResults(queen, jobId).map((result) => result.envelope);
  }

  /** Content-addressed, so a repeat is a no-op. Throws `hash_mismatch` when the bytes are not `sha256`. */
  putBlob(queen: KeyId, sha256: string, body: Body): void {
    takeIn(this.receiveBlob(queen, sha256), body);
  }

  /** The same, for a blob that comes in pieces: over the queen's limit it is refused on the way. */
  receiveBlob(queen: KeyId, sha256: string): BlobIntake {
    return queenIntake(this.store, this.maxQueenBytes, this.maxNodeBytes, queen, sha256);
  }

  openBlob(queen: KeyId, sha256: string): Pieces {
    const blob = this.store.openBlob(queen, sha256);
    if (blob === null) throw new NectaryError('not_found', 'no such blob', { details: { sha256 } });
    return blob;
  }

  getBlob(queen: KeyId, sha256: string): Uint8Array {
    const bytes = this.store.getBlob(queen, sha256);
    if (bytes === null) throw new NectaryError('not_found', 'no such blob', { details: { sha256 } });
    return bytes;
  }

  /** Workers that accepted the queen. Other workers of the node, and what they run, are not its business. */
  workers(queen: KeyId): WorkerInfo[] {
    const now = this.clock.nowMs();
    return this.store
      .listWorkers()
      .filter((known) => this.admission.worker(known.worker) && known.offer.queens.includes(queen))
      .map((known) => ({
        worker: known.worker,
        online: now - known.seen_ms <= this.leaseMs,
        last_seen_ms: known.seen_ms,
        free_slots: known.offer.free_slots,
        kinds: [...known.offer.kinds],
        adapters: [...known.offer.adapters],
        paused: (known.offer.paused ?? []).map((pause) => ({ ...pause })),
        resources: { ...known.offer.resources },
        ...(known.offer.agent_tools?.[queen] === undefined ? {} : { agent_tools: [...known.offer.agent_tools[queen]] }),
        ...(known.offer.models === undefined ? {} : { models: { ...known.offer.models } }),
        ...(known.offer.any_image?.includes(queen) === true ? { any_image: true as const } : {}),
        ...(setupsOf(known.offer, queen) === null ? {} : { setup: setupsOf(known.offer, queen)! }),
        ...(known.offer.context === true ? { context: true as const } : {}),
        ...(known.offer.caches?.includes(queen) === true ? { caches: true as const } : {}),
        ...(known.offer.docker?.includes(queen) === true ? { docker: true as const } : {}),
        ...(known.offer.image_notes === undefined ? {} : { image_notes: known.offer.image_notes }),
        ...(known.offer.limits === undefined ? {} : { limits: { ...known.offer.limits } }),
        egress: reachOf(known.offer, queen),
        ...(known.offer.env_for?.[queen] === undefined ? {} : { env: [...known.offer.env_for[queen]] }),
      }));
  }

  /** What the node keeps for all its queens together, for whoever runs it. `max_bytes`: null when it has no limit of its own. */
  room(): { bytes: number; max_bytes: number | null } {
    return { bytes: this.store.allBlobBytes(), max_bytes: this.maxNodeBytes === Infinity ? null : this.maxNodeBytes };
  }

  usage(queen: KeyId): QueenUsage {
    return {
      open_jobs: this.store.countJobs(queen, UNFINISHED),
      max_open_jobs: this.maxOpenJobs,
      kept_jobs: this.store.countJobs(queen),
      max_kept_jobs: this.maxKeptJobs,
      bytes: queenBytes(this.store, queen),
      max_bytes: this.maxQueenBytes,
    };
  }

  private worker(job: JobRecord, lease: LeaseRecord): JobWorker {
    const worker: JobWorker = {
      worker: lease.worker,
      last_beat_ms: lease.beat_at_ms,
      progress: lease.progress,
      stalled: false,
      hold_until_ms: lease.hold_until_ms,
    };
    if (lease.output_at_ms === null) return worker;
    worker.quiet_ms = this.clock.nowMs() - lease.output_at_ms;
    worker.stalled = job.state === 'running' && worker.quiet_ms >= stallMs(job);
    return worker;
  }

  /** Blob inputs of the job and the files of its stored results. */
  blobsNamedBy(job: JobRecord): string[] {
    const files = this.store.listResults(job.queen, job.job_id).flatMap((result) => readResult(result.envelope).view.blobs);
    return [...jobPayload(job).blobs, ...files];
  }

  /** Another queen's job is answered exactly like a job that does not exist. */
  private mustGet(queen: KeyId, jobId: string): JobRecord {
    const job = this.store.getJob(queen, jobId);
    if (job === null) throw new NectaryError('not_found', 'no such job', { details: { job_id: jobId } });
    return job;
  }
}

/** Until when the worker of an idle lease keeps the folder, by what it last said of it; null when it said nothing. */
function keptUntil(job: JobRecord, lease: LeaseRecord): number | null {
  const { progress } = lease;
  if (progress?.keep_ms === undefined) return null;
  // Said before the result: it counts from when the job ended.
  const from = progress.phase === 'idle' ? lease.beat_at_ms : (job.timeline.at(-1)?.at_ms ?? null);
  return from === null ? null : from + progress.keep_ms;
}
