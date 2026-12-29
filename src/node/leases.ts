// The worker side of the node: claim a job, keep the lease alive, hand in the result.

import {
  NectaryError,
  openAs,
  toHex,
  type Envelope,
  type JobEvent,
  type JobState,
  type KeyId,
} from '../protocol/index.ts';
import { Admission } from './admission.ts';
import { Conduct } from './conduct.ts';
import { DEFAULT_MAX_QUEEN_BYTES, workerIntake, takeIn, type BlobIntake, type QuotaOptions } from './quota.ts';
import type { Body, Pieces } from './blob.ts';
import type { Clock, Random } from '../ports.ts';
import { applyEvent, CLI_OUT_REASONS, Deadlines, holdUntil, jobPayload, mayRetry } from './lifecycle.ts';
import { askOf, keptFor, misfit, refusedBefore, stillOut, type Ask } from './matching.ts';
import { leavesFolder, readResult, type ResultView } from './view.ts';
import type { JobRecord, LeaseRecord, ResultRecord, Store } from './store.ts';
import { BeatSchema, ClaimIdSchema, OfferSchema, parseWire, type Beat, type CheckedOffer, type Offer, type Progress } from './wire.ts';

/** How long a lease lasts without a heartbeat, unless the node is configured otherwise. */
export const DEFAULT_LEASE_MS = 60_000;

export interface ClaimAnswer {
  lease_id: string;
  deadline_ms: number;
  job: Envelope;
}

/**
 * What a claim gets: a lease, or none, and the jobs the worker listed as held that will never come
 * back to it, so it can stop their work and drop it instead of keeping it for nothing.
 */
export interface ClaimReply {
  lease: ClaimAnswer | null;
  gone: string[];
}

/** A held job is over for good in these states. `lost` is not: a late result is still taken. */
const GONE_STATES: readonly JobState[] = ['cancelled', 'closed', 'done', 'failed', 'expired'];

const MAY_TAKE_RESULT: readonly JobState[] = ['queued', 'leased', 'running', 'lost'];

export interface HeartbeatAnswer {
  deadline_ms: number;
  /** Follow-up and cancel envelopes, repeated until acknowledged. */
  deliveries: Envelope[];
}

export interface ResultAnswer {
  job_id: string;
  seq: number;
  sha256: string;
  late: boolean;
}

export interface LeaseOptions {
  leaseMs: number;
}

export class Leases {
  private readonly leaseMs: number;

  private readonly store: Store;
  private readonly clock: Clock;
  private readonly random: Random;
  private readonly deadlines: Deadlines;
  private readonly maxQueenBytes: number;
  private readonly maxNodeBytes: number;
  private readonly admission: Admission;
  private readonly conduct: Conduct;

  constructor(
    store: Store,
    clock: Clock,
    random: Random,
    deadlines: Deadlines,
    options: Partial<LeaseOptions & QuotaOptions> = {},
    admission: Admission = new Admission(),
    conduct: Conduct = new Conduct(clock),
  ) {
    this.conduct = conduct;
    this.admission = admission;
    this.store = store;
    this.clock = clock;
    this.random = random;
    this.deadlines = deadlines;
    this.leaseMs = options.leaseMs ?? DEFAULT_LEASE_MS;
    this.maxQueenBytes = options.maxQueenBytes ?? DEFAULT_MAX_QUEEN_BYTES;
    this.maxNodeBytes = options.maxNodeBytes ?? Infinity;
  }

  /**
   * `lease`: the oldest queued job that fits the offer, with a new lease; null when none fits. A
   * repeated claim gets its first answer again: null stays null, even if a job fits now; a lease
   * comes back while it lives, and null once it ended: a job whose lease is over is not work to
   * start. `gone`: as of this moment, so a repeat may differ.
   */
  claim(worker: KeyId, rawClaimId: string, rawOffer: Offer): ClaimReply {
    return this.look(worker, rawClaimId, rawOffer) ?? this.nothing(worker, rawClaimId);
  }

  /** As `claim`, but null when there is nothing to say: the claim is left unanswered, and may be looked at again. */
  look(worker: KeyId, rawClaimId: string, rawOffer: Offer): ClaimReply | null {
    const claimId = parseWire(ClaimIdSchema, 'claim_id', rawClaimId);
    const offer = parseWire(OfferSchema, 'offer', rawOffer);
    // Even a claim that gets nothing tells the node the worker is there and what it can run: that
    // is what status reports when a job waits.
    const now = this.clock.nowMs();
    this.store.putWorker({ worker, offer, seen_ms: now });
    // A worker never reuses a claim_id once answered, so only a late network copy repeats one, and
    // none arrives this late.
    this.store.pruneClaims(now - 2 * this.leaseMs);
    const answered = this.answered(worker, claimId);
    const lease = answered === null ? this.grant(worker, claimId, offer) : answered.lease;
    const gone = this.gone(worker, offer.holding);
    if (answered === null && lease === null) {
      if (gone.length === 0) return null;
      this.nothing(worker, claimId);
    }
    return { lease, gone };
  }

  /** Answers a claim with no job, for good: the same one sent again gets the same. */
  nothing(worker: KeyId, claimId: string): ClaimReply {
    this.store.putClaim({ worker, claim_id: claimId, lease_id: null, at_ms: this.clock.nowMs() });
    return { lease: null, gone: [] };
  }

  /**
   * Held jobs whose work can no longer be delivered by this worker: over, or never its own. Read
   * after the lease is decided, so a job just handed back is not among them.
   */
  private gone(worker: KeyId, holding: string[]): string[] {
    return holding.filter((jobId) => {
      for (const queen of this.store.listQueens()) {
        const job = this.store.getJob(queen, jobId);
        if (job === null) continue;
        if (!this.store.listLeases(queen, jobId).some((lease) => lease.worker === worker)) continue;
        return GONE_STATES.includes(job.state);
      }
      return true;
    });
  }

  /** What the claim was answered before; null when it never was. */
  private answered(worker: KeyId, claimId: string): { lease: ClaimAnswer | null } | null {
    const answered = this.store.getClaim(worker, claimId);
    const earlier =
      answered !== null
        ? answered.lease_id === null
          ? null
          : this.store.getLease(answered.lease_id)
        : this.store.findLeaseByClaim(worker, claimId);
    if (answered === null && earlier === null) return null;
    return { lease: earlier === null || earlier.status === 'ended' ? null : this.claimAnswer(earlier) };
  }

  private grant(worker: KeyId, claimId: string, offer: CheckedOffer): ClaimAnswer | null {
    const now = this.clock.nowMs();
    const job = this.pick(worker, offer);
    if (job === null) return null;

    const lease: LeaseRecord = {
      queen: job.queen,
      lease_id: toHex(this.random.bytes(16)),
      job_id: job.job_id,
      worker,
      claim_id: claimId,
      attempt: job.attempts_used + 1,
      deadline_ms: now + this.leaseMs,
      counter: 0,
      progress: null,
      beat_at_ms: null,
      output_at_ms: null,
      stalled: false,
      hold_until_ms: holdUntil(job, now, this.leaseMs),
      status: 'active',
      pending: [],
    };
    // With nothing else in hand, what it stored for a result that never came is of no use, and would
    // take the room of the next one.
    const stale = this.unfinished(worker, job.queen).length === 0 ? this.store.listUploads(job.queen, worker) : [];
    this.store.transaction(() => {
      for (const { sha256 } of stale) this.store.deleteBlob(job.queen, sha256);
      applyEvent(this.store, this.clock, { ...job, attempts_used: lease.attempt }, 'claim');
      this.store.putLease(lease);
      this.store.putClaim({ worker, claim_id: claimId, lease_id: lease.lease_id, at_ms: now });
      // The job just handed out takes one of the slots the worker offered. Without this, a worker
      // that is now full would look ready to every job that waits, until its next claim.
      const free_slots = Math.max(0, offer.free_slots - 1);
      this.store.putWorker({ worker, offer: { ...offer, free_slots }, seen_ms: now });
    });
    this.deadlines.disarmQueue(job);
    this.deadlines.armLease(lease);
    this.deadlines.armHold(lease);
    return this.claimAnswer(lease);
  }

  heartbeat(worker: KeyId, leaseId: string, rawBeat: Beat): HeartbeatAnswer {
    const beat = parseWire(BeatSchema, 'heartbeat', rawBeat);
    const lease = this.mustOwn(worker, leaseId);
    this.seen(worker);
    // Checked first, so a beat sent twice gets the same answer even if the first one ended the lease.
    if (beat.counter <= lease.counter) return heartbeatAnswer(lease);
    // A lease ended by a cancel still answers until the worker has the cancel in hand.
    if (lease.status === 'ended' && lease.pending.length === 0) throw leaseExpired(leaseId);

    const acks = beat.acks ?? [];
    const next: LeaseRecord = {
      ...lease,
      counter: beat.counter,
      pending: lease.pending.filter((delivery) => !acks.includes(delivery.sha256)),
    };
    const now = this.clock.nowMs();
    const output = lease.status === 'active' && printedSomething(lease, beat);
    const resumed = output && lease.stalled;
    // Time spent pulling an image or copying inputs is not work: the limit counts again from here.
    const started = output && lease.output_at_ms === null;
    if (lease.status !== 'ended') {
      next.deadline_ms = now + this.leaseMs;
      next.progress = lease.status === 'idle' ? withTailOf(lease.progress, beat.progress) : beat.progress;
      next.beat_at_ms = now;
    }
    if (output) {
      next.output_at_ms = now;
      next.stalled = false;
    }
    if (started) next.hold_until_ms = holdUntil(this.jobOf(lease), now, this.leaseMs);
    this.store.transaction(() => {
      this.store.putLease(next);
      if (lease.status === 'active' && beat.progress.phase === 'running') {
        applyEvent(this.store, this.clock, this.jobOf(lease), 'started');
      }
      if (resumed) {
        const quiet_ms = now - (lease.output_at_ms ?? now);
        this.store.appendEvent(lease.queen, { at_ms: now, job_id: lease.job_id, kind: 'resumed', worker, quiet_ms });
      }
    });
    if (next.status !== 'ended') this.deadlines.armLease(next);
    if (output) this.deadlines.armStall(next);
    if (started) this.deadlines.armHold(next);
    return heartbeatAnswer(next);
  }

  result(leaseId: string, raw: unknown): ResultAnswer {
    const { view: payload, sha256, key } = readResult(raw);
    const lease = this.store.getLease(leaseId);
    if (lease === null) throw new NectaryError('not_found', 'no such lease', { details: { lease_id: leaseId } });
    if (key !== lease.worker) throw new NectaryError('forbidden', 'the result is not signed by the lease holder');
    const job = this.jobOf(lease);
    if (payload.job_id !== lease.job_id || payload.job_sha256 !== job.sha256) {
      throw new NectaryError('bad_request', 'the result answers another job');
    }

    const earlier = this.store
      .listResults(lease.queen, lease.job_id)
      .find((result) => result.lease_id === leaseId && result.seq === payload.seq);
    if (earlier !== undefined) {
      if (earlier.sha256 === sha256) return resultAnswer(earlier);
      throw new NectaryError('state_conflict', 'another result was already accepted for this lease and seq', {
        details: { state: job.state },
      });
    }

    // Only the holder of the job's latest lease may still be heard after its lease ended, and only
    // while nobody else has the job: that is a late result, not a stale one. Checked before the
    // blobs, so a worker whose lease is over is never asked to upload for nothing.
    const late = lease.status === 'ended';
    if (late && !(job.state === 'lost' && this.isLatest(lease))) throw leaseExpired(leaseId);

    const missing = [...new Set(payload.blobs)].filter(
      (hash) => this.store.openBlob(lease.queen, hash) === null,
    );
    if (missing.length > 0) {
      throw new NectaryError('missing_blobs', 'upload these blobs before the result', { details: { sha256: missing } });
    }
    // A result answers the latest follow-up, or the job itself when there is none.
    const expectedSeq = this.store.listFollowups(lease.queen, lease.job_id).at(-1)?.seq ?? 0;
    if (payload.seq !== expectedSeq) {
      throw new NectaryError('state_conflict', 'no follow-up is waiting for this seq', {
        details: { state: job.state, seq: expectedSeq },
      });
    }

    const { type, payload: body, key: signer, sig } = raw as Envelope;
    const record: ResultRecord = {
      queen: lease.queen,
      job_id: lease.job_id,
      lease_id: leaseId,
      seq: payload.seq,
      envelope: { type, payload: body, key: signer, sig },
      sha256,
      worker: lease.worker,
      status: payload.status,
      late,
    };
    // Only an agent job can get a follow-up, and only its worker can answer one: that worker stays
    // on the lease, heartbeating, for as long as it keeps the workspace. One that goes back to the queue
    // starts again from nothing, wherever it goes.
    const event = eventFor(payload, !late && mayRetry(this.store, job));
    const keeps = !late && event !== 'result_refused_retry' && jobPayload(job).run.kind === 'agent' && leavesFolder(payload);
    // The work is over either way, so is any silence: a follow-up counts its own from its start.
    const quiet = { output_at_ms: null, stalled: false, hold_until_ms: null };
    const after: LeaseRecord = keeps
      ? { ...lease, ...quiet, status: 'idle', deadline_ms: this.clock.nowMs() + this.leaseMs }
      : { ...lease, ...quiet, status: 'ended' };
    const next = this.store.transaction(() => {
      const moved = applyEvent(this.store, this.clock, job, event);
      this.store.putLease(after);
      this.store.putResult(record);
      this.store.settleBlobs(lease.queen, payload.blobs);
      return moved;
    });
    if (keeps) {
      this.deadlines.armLease(after);
      this.deadlines.disarmStall(leaseId);
      this.deadlines.disarmHold(leaseId);
    } else this.deadlines.disarmLease(leaseId);
    if (payload.status !== 'done') {
      const how = payload.reason === undefined ? payload.status : `${payload.status} ${payload.reason}`;
      for (const key of [lease.worker, lease.queen]) this.conduct.count(key, how);
    }
    if (next.state === 'queued') this.deadlines.armQueue(next);
    return resultAnswer(record);
  }

  /**
   * A worker's upload: the files of a result, into the blob space of a queen it has held a lease
   * for. Held, not holds: a late result still needs its files. Content-addressed, so a repeat is a
   * no-op; `hash_mismatch` when the bytes are not `sha256`.
   */
  putBlob(worker: KeyId, queen: KeyId, sha256: string, body: Body): void {
    takeIn(this.receiveBlob(worker, queen, sha256), body);
  }

  receiveBlob(worker: KeyId, queen: KeyId, sha256: string): BlobIntake {
    if (this.workedOn(worker, queen).length === 0) throw notItsQueen();
    const allowance = this.unfinished(worker, queen).reduce((total, job) => total + jobPayload(job).needs.max_out_bytes, 0);
    // The ceiling is twice the queen's own limit: one that filled its space still gets its results.
    return workerIntake(this.store, allowance, 2 * this.maxQueenBytes, this.maxNodeBytes, queen, worker, sha256);
  }

  /** An input of a job the worker has held a lease for. Any other blob does not exist for it. */
  getBlob(worker: KeyId, queen: KeyId, sha256: string): Uint8Array {
    this.openBlob(worker, queen, sha256);
    return this.store.getBlob(queen, sha256)!;
  }

  openBlob(worker: KeyId, queen: KeyId, sha256: string): Pieces {
    const jobs = this.workedOn(worker, queen);
    if (jobs.length === 0) throw notItsQueen();
    const named = jobs.some((job) => jobPayload(job).blobs.includes(sha256));
    const blob = named ? this.store.openBlob(queen, sha256) : null;
    if (blob === null) throw new NectaryError('not_found', 'no such blob', { details: { sha256 } });
    return blob;
  }

  private workedOn(worker: KeyId, queen: KeyId, states?: readonly JobState[]): JobRecord[] {
    return this.store.listJobs(queen, states).filter((job) => this.store.listLeases(queen, job.job_id).some((lease) => lease.worker === worker));
  }

  /** Jobs the worker had a lease on that may still take a result: `lost` ones take a late one. */
  private unfinished(worker: KeyId, queen: KeyId): JobRecord[] {
    return this.workedOn(worker, queen, MAY_TAKE_RESULT);
  }

  /**
   * What the queued jobs of the queens this worker works for ask of it and it does not give, the oldest first, by
   * what it last offered. For its owner, who alone can let a job have it; the node says only what each job already told it.
   */
  asks(worker: KeyId): Ask[] {
    const offer = this.store.getWorker(worker)?.offer;
    if (offer === undefined) return [];
    return this.store
      .listQueens()
      .filter((queen) => this.admission.queen(queen) && offer.queens.includes(queen))
      .flatMap((queen) => this.store.listJobs(queen, ['queued']))
      .sort((a, b) => a.submitted_at_ms - b.submitted_at_ms)
      .flatMap((job) => askOf(jobPayload(job), worker, offer) ?? []);
  }

  /**
   * A job the worker still holds the work of comes first, and needs no free slot. Otherwise the
   * oldest that fits. The worker's word on `holding` counts only for jobs it really had a lease on.
   * A job kept for another worker, which went silent with it, is not there for this one yet.
   */
  private pick(worker: KeyId, offer: CheckedOffer): JobRecord | null {
    const now = this.clock.nowMs();
    const candidates = this.store
      .listQueens()
      .filter((queen) => this.admission.queen(queen) && offer.queens.includes(queen))
      .flatMap((queen) => this.store.listJobs(queen, ['queued']))
      .filter((job) => misfit(jobPayload(job), worker, offer) === null && !refusedBefore(this.store, job, worker) && !stillOut(this.store, job, jobPayload(job), worker, offer))
      .filter((job) => (keptFor(this.store, job, now, this.leaseMs, this.admission)?.worker ?? worker) === worker);
    candidates.sort((a, b) => a.submitted_at_ms - b.submitted_at_ms);
    const held = candidates.find(
      (job) =>
        offer.holding.includes(job.job_id) &&
        this.store.listLeases(job.queen, job.job_id).some((lease) => lease.worker === worker),
    );
    if (held !== undefined) return held;
    return offer.free_slots < 1 ? null : (candidates[0] ?? null);
  }

  private seen(worker: KeyId): void {
    const known = this.store.getWorker(worker);
    if (known !== null) this.store.putWorker({ ...known, seen_ms: this.clock.nowMs() });
  }

  private isLatest(lease: LeaseRecord): boolean {
    return this.store.listLeases(lease.queen, lease.job_id).every((other) => other.attempt <= lease.attempt);
  }

  private jobOf(lease: LeaseRecord): JobRecord {
    const job = this.store.getJob(lease.queen, lease.job_id);
    if (job === null) throw new NectaryError('internal', 'a lease points to a job that is not stored');
    return job;
  }

  private mustOwn(worker: KeyId, leaseId: string): LeaseRecord {
    const lease = this.store.getLease(leaseId);
    if (lease === null) throw new NectaryError('not_found', 'no such lease', { details: { lease_id: leaseId } });
    if (lease.worker !== worker) throw new NectaryError('forbidden', 'the lease belongs to another worker');
    return lease;
  }

  private claimAnswer(lease: LeaseRecord): ClaimAnswer {
    return { lease_id: lease.lease_id, deadline_ms: lease.deadline_ms, job: this.jobOf(lease).envelope };
  }
}

/**
 * Whether this beat is new output from the work: the first beat in phase `running`, or a later
 * running beat whose tail differs from the last one. A beat repeating the same tail is a worker
 * alive, not work moving; neither is a beat in another phase or one that carries no tail, or a
 * worker that stops sending the tail would read as a job that woke up.
 */
/** A worker that only keeps a workspace says nothing of its output: what the work last printed stays. */
function withTailOf(before: Progress | null, now: Progress): Progress {
  if (before === null || now.tail !== undefined || now.sealed_tail !== undefined) return now;
  return {
    ...now,
    ...(before.tail === undefined ? {} : { tail: before.tail }),
    ...(before.sealed_tail === undefined ? {} : { sealed_tail: before.sealed_tail }),
  };
}

function printedSomething(lease: LeaseRecord, beat: Beat): boolean {
  if (beat.progress.phase !== 'running') return false;
  if (lease.output_at_ms === null) return true;
  const { tail, sealed_tail } = beat.progress;
  if (sealed_tail !== undefined) return sealed_tail !== lease.progress?.sealed_tail;
  return tail !== undefined && tail !== lease.progress?.tail;
}

function eventFor({ status, reason }: ResultView, retry: boolean): JobEvent {
  if (status === 'failed' && retry && reason !== undefined && CLI_OUT_REASONS.includes(reason)) return 'result_refused_retry';
  switch (status) {
    case 'done':
      return 'result_done';
    case 'failed':
    case 'timeout':
      return 'result_failed';
    case 'refused':
      return retry ? 'result_refused_retry' : 'result_refused_final';
  }
}

function notItsQueen(): NectaryError {
  return new NectaryError('forbidden', 'the worker holds no lease for this queen');
}

function leaseExpired(leaseId: string): NectaryError {
  return new NectaryError('lease_expired', 'the lease has ended; stop and drop the workspace', {
    details: { lease_id: leaseId },
  });
}

function heartbeatAnswer(lease: LeaseRecord): HeartbeatAnswer {
  return { deadline_ms: lease.deadline_ms, deliveries: lease.pending.map((delivery) => delivery.envelope) };
}

function resultAnswer(result: ResultRecord): ResultAnswer {
  return { job_id: result.job_id, seq: result.seq, sha256: result.sha256, late: result.late };
}
