// The claims that found nothing, held open until a job that fits is queued: what makes an idle worker
// take a job at once. Still pull only: the node answers a worker that asked, and never calls one.

import { NectaryError, type KeyId } from '../protocol/index.ts';
import type { Clock } from '../ports.ts';
import type { Admission } from './admission.ts';
import { MAX_WAIT_MS } from './events.ts';
import type { ClaimReply, Leases } from './leases.ts';
import { jobPayload } from './lifecycle.ts';
import { keptFor, misfit } from './matching.ts';
import type { JobRecord, Store } from './store.ts';
import { ClaimIdSchema, OfferSchema, parseWire, type CheckedOffer, type Offer } from './wire.ts';

interface Caller {
  resolve: (reply: ClaimReply) => void;
  reject: (error: unknown) => void;
}

interface Held {
  claimId: string;
  offer: CheckedOffer;
  /** More than one when the same claim came again before it was answered: all get the same answer. */
  callers: Set<Caller>;
  cancelTimer: () => void;
}

export class HeldClaims {
  /** By worker, the one that has waited longest first. A worker has one claim at a time. */
  private readonly held = new Map<KeyId, Held>();
  /** Jobs queued and not looked at yet. */
  private readonly news = new Map<string, { queen: KeyId; job_id: string }>();
  /** Jobs kept for the worker that had them: when each is there for the others too. */
  private readonly keptTimers = new Map<string, () => void>();

  private readonly store: Store;
  private readonly clock: Clock;
  private readonly leases: Leases;
  private readonly admission: Admission;
  private readonly leaseMs: number;
  private readonly onProblem: (text: string) => void;

  constructor(store: Store, clock: Clock, leases: Leases, admission: Admission, leaseMs: number, onProblem: (text: string) => void) {
    this.store = store;
    this.clock = clock;
    this.leases = leases;
    this.admission = admission;
    this.leaseMs = leaseMs;
    this.onProblem = onProblem;
  }

  /**
   * As `Leases.claim`, but one with nothing to get is answered when a job that fits is queued, or with
   * nothing once `waitMs` has passed. `gone`: the line it came on was cut. A claim with nobody left to
   * hear the answer is dropped, so no lease goes to it; sent again, it is looked at as if new.
   */
  claim(worker: KeyId, rawClaimId: string, rawOffer: Offer, waitMs = 0, gone?: AbortSignal): Promise<ClaimReply> {
    if (!Number.isSafeInteger(waitMs) || waitMs < 0) throw new NectaryError('bad_request', 'the wait must be a whole number of ms, 0 or more');
    const claimId = parseWire(ClaimIdSchema, 'claim_id', rawClaimId);
    const offer = parseWire(OfferSchema, 'offer', rawOffer);
    if (gone?.aborted === true) return Promise.resolve(nothing());
    // A late copy of one already answered says nothing of the claim the worker waits on now.
    if (this.store.getClaim(worker, claimId) !== null) return Promise.resolve(this.leases.claim(worker, claimId, offer));

    const reply = waitMs === 0 ? this.leases.claim(worker, claimId, offer) : this.leases.look(worker, claimId, offer);
    const before = this.held.get(worker);
    if (before !== undefined && before.claimId !== claimId) {
      // The worker asks anew, so it no longer waits for that one: it stopped and started, most likely.
      this.end(worker, before, this.leases.nothing(worker, before.claimId));
    } else if (before !== undefined && reply !== null) this.end(worker, before, reply);
    if (reply !== null) return Promise.resolve(reply);
    return this.hold(worker, claimId, offer, Math.min(waitMs, MAX_WAIT_MS), gone);
  }

  /**
   * The job is in the queue. Looked at once whatever put it there is done, never in the middle: a
   * submit must not find its job leased before it has answered.
   */
  queued(job: JobRecord): void {
    this.news.set(nameOf(job), { queen: job.queen, job_id: job.job_id });
    if (this.news.size === 1) queueMicrotask(() => this.look());
  }

  /** The admitted keys changed: a worker left out waits for nothing, and a queen let in again has its jobs looked at. */
  admitted(): void {
    for (const [worker, held] of [...this.held]) if (!this.admission.worker(worker)) this.end(worker, held, nothing());
    for (const queen of this.store.listQueens()) for (const job of this.store.listJobs(queen, ['queued'])) this.queued(job);
  }

  private hold(worker: KeyId, claimId: string, offer: CheckedOffer, waitMs: number, gone: AbortSignal | undefined): Promise<ClaimReply> {
    return new Promise((resolve, reject) => {
      const caller: Caller = { resolve, reject };
      const same = this.held.get(worker);
      same?.cancelTimer();
      const held: Held = same ?? { claimId, offer, callers: new Set(), cancelTimer: () => undefined };
      held.offer = offer;
      held.callers.add(caller);
      held.cancelTimer = this.clock.after(waitMs, () => this.timeUp(worker, held));
      this.held.set(worker, held);
      gone?.addEventListener('abort', () => this.leave(worker, held, caller), { once: true });
    });
  }

  private timeUp(worker: KeyId, held: Held): void {
    this.answering(worker, held, () => this.leases.nothing(worker, held.claimId));
  }

  private leave(worker: KeyId, held: Held, caller: Caller): void {
    if (!held.callers.delete(caller)) return;
    caller.resolve(nothing());
    if (held.callers.size > 0) return;
    held.cancelTimer();
    if (this.held.get(worker) === held) this.held.delete(worker);
  }

  private end(worker: KeyId, held: Held, reply: ClaimReply): void {
    this.letGo(worker, held);
    for (const caller of held.callers) caller.resolve(reply);
    held.callers.clear();
  }

  private letGo(worker: KeyId, held: Held): void {
    held.cancelTimer();
    if (this.held.get(worker) === held) this.held.delete(worker);
  }

  /** What `reply` gives answers the claim; null leaves it held. A fault of the node's is that call's error, not the process's end. */
  private answering(worker: KeyId, held: Held, reply: () => ClaimReply | null): void {
    try {
      const answer = reply();
      if (answer !== null) this.end(worker, held, answer);
    } catch (thrown) {
      this.letGo(worker, held);
      for (const caller of held.callers) caller.reject(thrown);
      held.callers.clear();
    }
  }

  private look(): void {
    const names = [...this.news.values()];
    this.news.clear();
    try {
      const jobs = names.flatMap(({ queen, job_id }) => {
        const job = this.store.getJob(queen, job_id);
        return job?.state === 'queued' ? [job] : [];
      });
      for (const job of jobs) this.lookAgainOnceFree(job);
      for (const [worker, held] of [...this.held]) {
        // Nothing else in the queue fitted it before, so only one of these can.
        if (!jobs.some((job) => misfit(jobPayload(job), worker, held.offer) === null)) continue;
        this.answering(worker, held, () => this.leases.look(worker, held.claimId, held.offer));
      }
    } catch (thrown) {
      // The claims are still held: each ends in its time, and its worker asks again.
      this.onProblem(`looking for a worker that waits for a job: ${thrown instanceof Error ? thrown.message : String(thrown)}`);
    }
  }

  /** A job kept for the worker that went silent with it: nothing happens when that ends, so a timer says it. */
  private lookAgainOnceFree(job: JobRecord): void {
    const name = nameOf(job);
    this.keptTimers.get(name)?.();
    this.keptTimers.delete(name);
    const now = this.clock.nowMs();
    const kept = keptFor(this.store, job, now, this.leaseMs, this.admission);
    if (kept === null) return;
    this.keptTimers.set(
      name,
      this.clock.after(kept.until_ms - now, () => {
        this.keptTimers.delete(name);
        this.queued(job);
      }),
    );
  }
}

function nothing(): ClaimReply {
  return { lease: null, gone: [] };
}

function nameOf(job: { queen: KeyId; job_id: string }): string {
  return `${job.queen} ${job.job_id}`;
}
