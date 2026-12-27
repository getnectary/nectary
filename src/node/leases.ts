// The donor side of the node: claim a job, keep the lease alive, hand in the result.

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
import { DEFAULT_MAX_PROJECT_BYTES, donorIntake, takeIn, type BlobIntake, type QuotaOptions } from './quota.ts';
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
 * What a claim gets: a lease, or none, and the jobs the donor listed as held that will never come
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
  private readonly maxProjectBytes: number;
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
    this.maxProjectBytes = options.maxProjectBytes ?? DEFAULT_MAX_PROJECT_BYTES;
    this.maxNodeBytes = options.maxNodeBytes ?? Infinity;
  }

  /**
   * `lease`: the oldest queued job that fits the offer, with a new lease; null when none fits. A
   * repeated claim gets its first answer again: null stays null, even if a job fits now; a lease
   * comes back while it lives, and null once it ended: a job whose lease is over is not work to
   * start. `gone`: as of this moment, so a repeat may differ.
   */
  claim(donor: KeyId, rawClaimId: string, rawOffer: Offer): ClaimReply {
    return this.look(donor, rawClaimId, rawOffer) ?? this.nothing(donor, rawClaimId);
  }

  /** As `claim`, but null when there is nothing to say: the claim is left unanswered, and may be looked at again. */
  look(donor: KeyId, rawClaimId: string, rawOffer: Offer): ClaimReply | null {
    const claimId = parseWire(ClaimIdSchema, 'claim_id', rawClaimId);
    const offer = parseWire(OfferSchema, 'offer', rawOffer);
    // Even a claim that gets nothing tells the node the donor is there and what it can run: that
    // is what status reports when a job waits.
    const now = this.clock.nowMs();
    this.store.putDonor({ donor, offer, seen_ms: now });
    // A donor never reuses a claim_id once answered, so only a late network copy repeats one, and
    // none arrives this late.
    this.store.pruneClaims(now - 2 * this.leaseMs);
    const answered = this.answered(donor, claimId);
    const lease = answered === null ? this.grant(donor, claimId, offer) : answered.lease;
    const gone = this.gone(donor, offer.holding);
    if (answered === null && lease === null) {
      if (gone.length === 0) return null;
      this.nothing(donor, claimId);
    }
    return { lease, gone };
  }

  /** Answers a claim with no job, for good: the same one sent again gets the same. */
  nothing(donor: KeyId, claimId: string): ClaimReply {
    this.store.putClaim({ donor, claim_id: claimId, lease_id: null, at_ms: this.clock.nowMs() });
    return { lease: null, gone: [] };
  }

  /**
   * Held jobs whose work can no longer be delivered by this donor: over, or never its own. Read
   * after the lease is decided, so a job just handed back is not among them.
   */
  private gone(donor: KeyId, holding: string[]): string[] {
    return holding.filter((jobId) => {
      for (const project of this.store.listProjects()) {
        const job = this.store.getJob(project, jobId);
        if (job === null) continue;
        if (!this.store.listLeases(project, jobId).some((lease) => lease.donor === donor)) continue;
        return GONE_STATES.includes(job.state);
      }
      return true;
    });
  }

  /** What the claim was answered before; null when it never was. */
  private answered(donor: KeyId, claimId: string): { lease: ClaimAnswer | null } | null {
    const answered = this.store.getClaim(donor, claimId);
    const earlier =
      answered !== null
        ? answered.lease_id === null
          ? null
          : this.store.getLease(answered.lease_id)
        : this.store.findLeaseByClaim(donor, claimId);
    if (answered === null && earlier === null) return null;
    return { lease: earlier === null || earlier.status === 'ended' ? null : this.claimAnswer(earlier) };
  }

  private grant(donor: KeyId, claimId: string, offer: CheckedOffer): ClaimAnswer | null {
    const now = this.clock.nowMs();
    const job = this.pick(donor, offer);
    if (job === null) return null;

    const lease: LeaseRecord = {
      project: job.project,
      lease_id: toHex(this.random.bytes(16)),
      job_id: job.job_id,
      donor,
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
    const stale = this.unfinished(donor, job.project).length === 0 ? this.store.listUploads(job.project, donor) : [];
    this.store.transaction(() => {
      for (const { sha256 } of stale) this.store.deleteBlob(job.project, sha256);
      applyEvent(this.store, this.clock, { ...job, attempts_used: lease.attempt }, 'claim');
      this.store.putLease(lease);
      this.store.putClaim({ donor, claim_id: claimId, lease_id: lease.lease_id, at_ms: now });
      // The job just handed out takes one of the slots the donor offered. Without this, a donor
      // that is now full would look ready to every job that waits, until its next claim.
      const free_slots = Math.max(0, offer.free_slots - 1);
      this.store.putDonor({ donor, offer: { ...offer, free_slots }, seen_ms: now });
    });
    this.deadlines.disarmQueue(job);
    this.deadlines.armLease(lease);
    this.deadlines.armHold(lease);
    return this.claimAnswer(lease);
  }

  heartbeat(donor: KeyId, leaseId: string, rawBeat: Beat): HeartbeatAnswer {
    const beat = parseWire(BeatSchema, 'heartbeat', rawBeat);
    const lease = this.mustOwn(donor, leaseId);
    this.seen(donor);
    // Checked first, so a beat sent twice gets the same answer even if the first one ended the lease.
    if (beat.counter <= lease.counter) return heartbeatAnswer(lease);
    // A lease ended by a cancel still answers until the donor has the cancel in hand.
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
        this.store.appendEvent(lease.project, { at_ms: now, job_id: lease.job_id, kind: 'resumed', donor, quiet_ms });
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
    if (key !== lease.donor) throw new NectaryError('forbidden', 'the result is not signed by the lease holder');
    const job = this.jobOf(lease);
    if (payload.job_id !== lease.job_id || payload.job_sha256 !== job.sha256) {
      throw new NectaryError('bad_request', 'the result answers another job');
    }

    const earlier = this.store
      .listResults(lease.project, lease.job_id)
      .find((result) => result.lease_id === leaseId && result.seq === payload.seq);
    if (earlier !== undefined) {
      if (earlier.sha256 === sha256) return resultAnswer(earlier);
      throw new NectaryError('state_conflict', 'another result was already accepted for this lease and seq', {
        details: { state: job.state },
      });
    }

    // Only the holder of the job's latest lease may still be heard after its lease ended, and only
    // while nobody else has the job: that is a late result, not a stale one. Checked before the
    // blobs, so a donor whose lease is over is never asked to upload for nothing.
    const late = lease.status === 'ended';
    if (late && !(job.state === 'lost' && this.isLatest(lease))) throw leaseExpired(leaseId);

    const missing = [...new Set(payload.blobs)].filter(
      (hash) => this.store.openBlob(lease.project, hash) === null,
    );
    if (missing.length > 0) {
      throw new NectaryError('missing_blobs', 'upload these blobs before the result', { details: { sha256: missing } });
    }
    // A result answers the latest follow-up, or the job itself when there is none.
    const expectedSeq = this.store.listFollowups(lease.project, lease.job_id).at(-1)?.seq ?? 0;
    if (payload.seq !== expectedSeq) {
      throw new NectaryError('state_conflict', 'no follow-up is waiting for this seq', {
        details: { state: job.state, seq: expectedSeq },
      });
    }

    const { type, payload: body, key: signer, sig } = raw as Envelope;
    const record: ResultRecord = {
      project: lease.project,
      job_id: lease.job_id,
      lease_id: leaseId,
      seq: payload.seq,
      envelope: { type, payload: body, key: signer, sig },
      sha256,
      donor: lease.donor,
      status: payload.status,
      late,
    };
    // Only an agent job can get a follow-up, and only its donor can answer one: that donor stays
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
      this.store.settleBlobs(lease.project, payload.blobs);
      return moved;
    });
    if (keeps) {
      this.deadlines.armLease(after);
      this.deadlines.disarmStall(leaseId);
      this.deadlines.disarmHold(leaseId);
    } else this.deadlines.disarmLease(leaseId);
    if (payload.status !== 'done') {
      const how = payload.reason === undefined ? payload.status : `${payload.status} ${payload.reason}`;
      for (const key of [lease.donor, lease.project]) this.conduct.count(key, how);
    }
    if (next.state === 'queued') this.deadlines.armQueue(next);
    return resultAnswer(record);
  }

  /**
   * A donor's upload: the files of a result, into the blob space of a project it has held a lease
   * for. Held, not holds: a late result still needs its files. Content-addressed, so a repeat is a
   * no-op; `hash_mismatch` when the bytes are not `sha256`.
   */
  putBlob(donor: KeyId, project: KeyId, sha256: string, body: Body): void {
    takeIn(this.receiveBlob(donor, project, sha256), body);
  }

  receiveBlob(donor: KeyId, project: KeyId, sha256: string): BlobIntake {
    if (this.workedOn(donor, project).length === 0) throw notItsProject();
    const allowance = this.unfinished(donor, project).reduce((total, job) => total + jobPayload(job).needs.max_out_bytes, 0);
    // The ceiling is twice the project's own limit: one that filled its space still gets its results.
    return donorIntake(this.store, allowance, 2 * this.maxProjectBytes, this.maxNodeBytes, project, donor, sha256);
  }

  /** An input of a job the donor has held a lease for. Any other blob does not exist for it. */
  getBlob(donor: KeyId, project: KeyId, sha256: string): Uint8Array {
    this.openBlob(donor, project, sha256);
    return this.store.getBlob(project, sha256)!;
  }

  openBlob(donor: KeyId, project: KeyId, sha256: string): Pieces {
    const jobs = this.workedOn(donor, project);
    if (jobs.length === 0) throw notItsProject();
    const named = jobs.some((job) => jobPayload(job).blobs.includes(sha256));
    const blob = named ? this.store.openBlob(project, sha256) : null;
    if (blob === null) throw new NectaryError('not_found', 'no such blob', { details: { sha256 } });
    return blob;
  }

  private workedOn(donor: KeyId, project: KeyId, states?: readonly JobState[]): JobRecord[] {
    return this.store.listJobs(project, states).filter((job) => this.store.listLeases(project, job.job_id).some((lease) => lease.donor === donor));
  }

  /** Jobs the donor had a lease on that may still take a result: `lost` ones take a late one. */
  private unfinished(donor: KeyId, project: KeyId): JobRecord[] {
    return this.workedOn(donor, project, MAY_TAKE_RESULT);
  }

  /**
   * What the queued jobs of the projects this donor works for ask of it and it does not give, the oldest first, by
   * what it last offered. For its owner, who alone can let a job have it; the node says only what each job already told it.
   */
  asks(donor: KeyId): Ask[] {
    const offer = this.store.getDonor(donor)?.offer;
    if (offer === undefined) return [];
    return this.store
      .listProjects()
      .filter((project) => this.admission.project(project) && offer.projects.includes(project))
      .flatMap((project) => this.store.listJobs(project, ['queued']))
      .sort((a, b) => a.submitted_at_ms - b.submitted_at_ms)
      .flatMap((job) => askOf(jobPayload(job), donor, offer) ?? []);
  }

  /**
   * A job the donor still holds the work of comes first, and needs no free slot. Otherwise the
   * oldest that fits. The donor's word on `holding` counts only for jobs it really had a lease on.
   * A job kept for another donor, which went silent with it, is not there for this one yet.
   */
  private pick(donor: KeyId, offer: CheckedOffer): JobRecord | null {
    const now = this.clock.nowMs();
    const candidates = this.store
      .listProjects()
      .filter((project) => this.admission.project(project) && offer.projects.includes(project))
      .flatMap((project) => this.store.listJobs(project, ['queued']))
      .filter((job) => misfit(jobPayload(job), donor, offer) === null && !refusedBefore(this.store, job, donor) && !stillOut(this.store, job, jobPayload(job), donor, offer))
      .filter((job) => (keptFor(this.store, job, now, this.leaseMs, this.admission)?.donor ?? donor) === donor);
    candidates.sort((a, b) => a.submitted_at_ms - b.submitted_at_ms);
    const held = candidates.find(
      (job) =>
        offer.holding.includes(job.job_id) &&
        this.store.listLeases(job.project, job.job_id).some((lease) => lease.donor === donor),
    );
    if (held !== undefined) return held;
    return offer.free_slots < 1 ? null : (candidates[0] ?? null);
  }

  private seen(donor: KeyId): void {
    const known = this.store.getDonor(donor);
    if (known !== null) this.store.putDonor({ ...known, seen_ms: this.clock.nowMs() });
  }

  private isLatest(lease: LeaseRecord): boolean {
    return this.store.listLeases(lease.project, lease.job_id).every((other) => other.attempt <= lease.attempt);
  }

  private jobOf(lease: LeaseRecord): JobRecord {
    const job = this.store.getJob(lease.project, lease.job_id);
    if (job === null) throw new NectaryError('internal', 'a lease points to a job that is not stored');
    return job;
  }

  private mustOwn(donor: KeyId, leaseId: string): LeaseRecord {
    const lease = this.store.getLease(leaseId);
    if (lease === null) throw new NectaryError('not_found', 'no such lease', { details: { lease_id: leaseId } });
    if (lease.donor !== donor) throw new NectaryError('forbidden', 'the lease belongs to another worker');
    return lease;
  }

  private claimAnswer(lease: LeaseRecord): ClaimAnswer {
    return { lease_id: lease.lease_id, deadline_ms: lease.deadline_ms, job: this.jobOf(lease).envelope };
  }
}

/**
 * Whether this beat is new output from the work: the first beat in phase `running`, or a later
 * running beat whose tail differs from the last one. A beat repeating the same tail is a donor
 * alive, not work moving; neither is a beat in another phase or one that carries no tail, or a
 * donor that stops sending the tail would read as a job that woke up.
 */
/** A donor that only keeps a workspace says nothing of its output: what the work last printed stays. */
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

function notItsProject(): NectaryError {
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
