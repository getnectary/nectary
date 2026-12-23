// A network that misbehaves on purpose, between bridge or donor and the node. From a seed it drops
// requests, drops replies after the node applied the call, holds a request so a later one reaches
// the node first, delays replies, and delivers a request twice. Same seed, same faults, every run.

import type { Envelope, KeyId } from '../protocol/index.ts';
import type { Clock } from '../ports.ts';
import { NoReply, type NodeLink } from '../donor/index.ts';
import type { ProjectLink } from '../bridge/index.ts';
import type { Arriving, Beat, Body, ClaimReply, FollowupAnswer, HeartbeatAnswer, JobStatus, NodeEvent, Offer, ResultAnswer, StateAnswer, SubmitAnswer, WorkerInfo } from '../node/index.ts';
import { SeededRandom } from './seeded-random.ts';

/** Chance of each fault per call, each drawn on its own. Zero everywhere is a perfect network. */
export interface FaultRates {
  /** The request never reaches the node. */
  dropRequest: number;
  /** The node applies the call and the reply is lost. */
  dropReply: number;
  /** The request is held up to `maxDelayMs` before it reaches the node: later calls may pass it. */
  reorder: number;
  /** The reply is held up to `maxDelayMs`. */
  delay: number;
  /** The node gets the request a second time, up to `maxDelayMs` later; that reply goes nowhere. */
  duplicate: number;
  maxDelayMs: number;
}

export const NO_FAULTS: FaultRates = { dropRequest: 0, dropReply: 0, reorder: 0, delay: 0, duplicate: 0, maxDelayMs: 0 };

export const SOME_FAULTS: FaultRates = {
  dropRequest: 0.1,
  dropReply: 0.1,
  reorder: 0.2,
  delay: 0.2,
  duplicate: 0.1,
  maxDelayMs: 3_000,
};

export type FaultKind = 'drop_request' | 'drop_reply' | 'reorder' | 'delay' | 'duplicate';

/** One call as it crossed the network: which faults hit it. For tests that check faults happened. */
export interface Crossing {
  side: string;
  call: string;
  faults: FaultKind[];
}

/**
 * The faulty network itself. Links made from it share its random source, so the faults of a whole
 * scenario come from one seed. Every wait is on the injected clock.
 */
export class Transport {
  readonly log: Crossing[] = [];
  private readonly random: SeededRandom;

  private readonly clock: Clock;
  private readonly rates: FaultRates;

  constructor(
    clock: Clock,
    seed: number,
    rates: FaultRates = SOME_FAULTS,
  ) {
    this.clock = clock;
    this.rates = rates;
    this.random = new SeededRandom(seed);
  }

  /** A donor's link to the node, through this network. */
  donor(inner: NodeLink, side = 'donor'): NodeLink {
    const cross = <T>(call: string, fn: () => Promise<T>) => this.cross(side, call, fn);
    return {
      claim: (claimId: string, offer: Offer, waitMs?: number, cut?: AbortSignal): Promise<ClaimReply> => cross('claim', () => inner.claim(claimId, offer, waitMs, cut)),
      heartbeat: (leaseId: string, beat: Beat): Promise<HeartbeatAnswer> => cross('heartbeat', () => inner.heartbeat(leaseId, beat)),
      putBlob: (project: KeyId, sha256: string, body: Body): Promise<void> =>
        cross('putBlob', () => inner.putBlob(project, sha256, body)),
      getBlob: (project: KeyId, sha256: string): Promise<Arriving> => cross('getBlob', () => inner.getBlob(project, sha256)),
      result: (leaseId: string, envelope: Envelope): Promise<ResultAnswer> => cross('result', () => inner.result(leaseId, envelope)),
    };
  }

  /** A project's link to the node, through this network. */
  project(inner: ProjectLink, side = 'bridge'): ProjectLink {
    const cross = <T>(call: string, fn: () => Promise<T>) => this.cross(side, call, fn);
    return {
      submit: (job: Envelope): Promise<SubmitAnswer> => cross('submit', () => inner.submit(job)),
      status: (jobId: string): Promise<JobStatus> => cross('status', () => inner.status(jobId)),
      followup: (followup: Envelope): Promise<FollowupAnswer> => cross('followup', () => inner.followup(followup)),
      cancel: (cancel: Envelope): Promise<StateAnswer> => cross('cancel', () => inner.cancel(cancel)),
      close: (jobId: string): Promise<StateAnswer> => cross('close', () => inner.close(jobId)),
      results: (jobId: string): Promise<Envelope[]> => cross('results', () => inner.results(jobId)),
      putBlob: (sha256: string, body: Body): Promise<void> => cross('putBlob', () => inner.putBlob(sha256, body)),
      getBlob: (sha256: string): Promise<Arriving> => cross('getBlob', () => inner.getBlob(sha256)),
      events: (cursor: number, waitMs: number): Promise<NodeEvent[]> => cross('events', () => inner.events(cursor, waitMs)),
      workers: (): Promise<WorkerInfo[]> => cross('workers', () => inner.workers()),
    };
  }

  private async cross<T>(side: string, call: string, fn: () => Promise<T>): Promise<T> {
    // Every draw is made up front, in a fixed order, so the faults of a call do not depend on how
    // its promises happen to interleave with other calls.
    const faults: FaultKind[] = [];
    const roll = (kind: FaultKind, rate: number) => {
      const hit = this.random.float() < rate;
      if (hit) faults.push(kind);
      return hit;
    };
    const dropRequest = roll('drop_request', this.rates.dropRequest);
    const dropReply = roll('drop_reply', this.rates.dropReply);
    const holdRequest = roll('reorder', this.rates.reorder) ? this.someDelay() : 0;
    const holdReply = roll('delay', this.rates.delay) ? this.someDelay() : 0;
    const duplicateAfter = roll('duplicate', this.rates.duplicate) ? this.someDelay() : null;
    this.log.push({ side, call, faults });

    if (dropRequest) {
      await this.sleep(holdRequest);
      throw new NoReply('the request was lost on the way');
    }
    await this.sleep(holdRequest);
    const reply = settle(fn);
    if (duplicateAfter !== null) {
      // The copy's answer reaches nobody, error or not.
      void this.sleep(duplicateAfter).then(() => settle(fn));
    }
    const outcome = await reply;
    await this.sleep(holdReply);
    if (dropReply) throw new NoReply('the reply was lost after the node applied the call');
    if (!outcome.ok) throw outcome.error;
    return outcome.value;
  }

  private someDelay(): number {
    return 1 + Math.floor(this.random.float() * this.rates.maxDelayMs);
  }

  private sleep(ms: number): Promise<void> {
    if (ms <= 0) return Promise.resolve();
    return new Promise((resolve) => {
      this.clock.after(ms, resolve);
    });
  }
}

type Settled<T> = { ok: true; value: T } | { ok: false; error: unknown };

function settle<T>(fn: () => Promise<T>): Promise<Settled<T>> {
  try {
    return fn().then(
      (value) => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error }),
    );
  } catch (error) {
    return Promise.resolve({ ok: false as const, error });
  }
}
