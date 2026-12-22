import { describe, expect, it } from 'vitest';
import { NoReply, type NodeLink } from '../../src/donor/index.ts';
import type { Beat, ClaimReply, HeartbeatAnswer, Offer, ResultAnswer } from '../../src/node/index.ts';
import { NectaryError, type Envelope } from '../../src/protocol/index.ts';
import { NO_FAULTS, SOME_FAULTS, Transport, VirtualClock, type FaultRates } from '../../src/testkit/index.ts';

const OFFER: Offer = { kinds: [], adapters: [], sandboxes: [], images: [], resources: {}, projects: [], free_slots: 0 };

/** A node stand-in that records what reached it and when. */
class Recorder implements NodeLink {
  readonly reached: Array<{ call: string; arg: string; at_ms: number }> = [];

  constructor(private readonly clock: VirtualClock) {}

  claim(claimId: string): Promise<ClaimReply> {
    this.reached.push({ call: 'claim', arg: claimId, at_ms: this.clock.nowMs() });
    return Promise.resolve({ lease: null, gone: [claimId] });
  }

  heartbeat(leaseId: string, beat: Beat): Promise<HeartbeatAnswer> {
    this.reached.push({ call: 'heartbeat', arg: String(beat.counter), at_ms: this.clock.nowMs() });
    if (leaseId === 'over') return Promise.reject(new NectaryError('lease_expired', 'the lease has ended'));
    return Promise.resolve({ deadline_ms: 0, deliveries: [] });
  }

  putBlob(): Promise<void> {
    return Promise.resolve();
  }

  getBlob(): Promise<Uint8Array> {
    return Promise.reject(new Error('not used'));
  }

  result(): Promise<ResultAnswer> {
    return Promise.reject(new Error('not used'));
  }
}

const only = (rates: Partial<FaultRates>): FaultRates => ({ ...NO_FAULTS, maxDelayMs: 1_000, ...rates });

async function outcomeOf<T>(clock: VirtualClock, promise: Promise<T>): Promise<{ value?: T; error?: unknown; at_ms: number }> {
  let settled: { value?: T; error?: unknown; at_ms: number } | null = null;
  promise.then(
    (value) => (settled = { value, at_ms: clock.nowMs() }),
    (error: unknown) => (settled = { error, at_ms: clock.nowMs() }),
  );
  await clock.advanceAsync(10_000);
  if (settled === null) throw new Error('the call never settled');
  return settled;
}

function world(rates: FaultRates, seed = 1) {
  const clock = new VirtualClock(0);
  const node = new Recorder(clock);
  const transport = new Transport(clock, seed, rates);
  return { clock, node, transport, link: transport.donor(node) };
}

describe('Transport', () => {
  it('passes calls, answers and node errors through unchanged when it has no faults', async () => {
    const { clock, node, link } = world(NO_FAULTS);
    const answered = await outcomeOf(clock, link.claim('c1', OFFER));
    expect(answered.value).toEqual({ lease: null, gone: ['c1'] });
    const refused = await outcomeOf(clock, link.heartbeat('over', { counter: 1, progress: { phase: 'running' } }));
    expect(refused.error).toBeInstanceOf(NectaryError);
    expect((refused.error as NectaryError).code).toBe('lease_expired');
    // No wait on either leg: the node got each call, and the caller its answer, at once.
    expect(node.reached.map((entry) => entry.at_ms)).toEqual([answered.at_ms, refused.at_ms]);
  });

  it('a dropped request never reaches the node and the caller gets no reply', async () => {
    const { clock, node, link } = world(only({ dropRequest: 1 }));
    expect((await outcomeOf(clock, link.claim('c1', OFFER))).error).toBeInstanceOf(NoReply);
    expect(node.reached).toEqual([]);
  });

  it('a dropped reply is lost after the node applied the call', async () => {
    const { clock, node, link } = world(only({ dropReply: 1 }));
    expect((await outcomeOf(clock, link.claim('c1', OFFER))).error).toBeInstanceOf(NoReply);
    expect(node.reached.map((entry) => entry.arg)).toEqual(['c1']);
  });

  it('a duplicated request reaches the node twice, the copy later, and the caller gets one answer', async () => {
    const { clock, node, link } = world(only({ duplicate: 1 }));
    const outcome = await outcomeOf(clock, link.claim('c1', OFFER));
    expect(outcome.value).toEqual({ lease: null, gone: ['c1'] });
    expect(node.reached.map((entry) => entry.arg)).toEqual(['c1', 'c1']);
    expect(node.reached[1]!.at_ms).toBeGreaterThan(node.reached[0]!.at_ms);
  });

  it('a delayed reply reaches the caller later than the node answered', async () => {
    const { clock, node, link } = world(only({ delay: 1 }));
    const outcome = await outcomeOf(clock, link.claim('c1', OFFER));
    expect(node.reached[0]!.at_ms).toBe(0);
    expect(outcome.at_ms).toBeGreaterThan(0);
    expect(outcome.at_ms).toBeLessThanOrEqual(1_000);
  });

  it('a held request can reach the node after one sent later', async () => {
    // Seed and rates picked so the first request is held longer than the second.
    for (let seed = 1; seed < 50; seed += 1) {
      const { clock, node, link } = world(only({ reorder: 0.5 }), seed);
      const first = link.heartbeat('l', { counter: 1, progress: { phase: 'running' } });
      const second = link.heartbeat('l', { counter: 2, progress: { phase: 'running' } });
      await outcomeOf(clock, Promise.all([first, second]));
      if (node.reached.map((entry) => entry.arg).join() === '2,1') return;
    }
    throw new Error('no seed reordered two requests');
  });

  it('gives the same faults for the same seed, and others for another', async () => {
    const run = async (seed: number) => {
      const { clock, transport, link } = world(SOME_FAULTS, seed);
      for (let index = 0; index < 50; index += 1) await outcomeOf(clock, link.claim(`c${index}`, OFFER));
      return transport.log;
    };
    expect(await run(7)).toEqual(await run(7));
    expect(await run(7)).not.toEqual(await run(8));
  });

  it('logs each call with the faults that hit it, every kind among them over enough calls', async () => {
    const { clock, transport, link } = world(SOME_FAULTS, 3);
    for (let index = 0; index < 200; index += 1) await outcomeOf(clock, link.claim(`c${index}`, OFFER));
    expect(transport.log).toHaveLength(200);
    expect(new Set(transport.log.flatMap((crossing) => crossing.faults))).toEqual(
      new Set(['drop_request', 'drop_reply', 'reorder', 'delay', 'duplicate']),
    );
  });

  it('carries a project link the same way', async () => {
    const clock = new VirtualClock(0);
    const transport = new Transport(clock, 1, only({ dropReply: 1 }));
    const submitted: Envelope[] = [];
    const inner = {
      submit: (job: Envelope) => {
        submitted.push(job);
        return Promise.resolve({ job_id: 'j', sha256: 's' });
      },
    } as unknown as Parameters<Transport['project']>[0];
    const link = transport.project(inner);
    const envelope = { type: 't', payload: 'p', key: 'k', sig: 's' } as Envelope;
    expect((await outcomeOf(clock, link.submit(envelope))).error).toBeInstanceOf(NoReply);
    expect(submitted).toEqual([envelope]);
    expect(transport.log).toEqual([{ side: 'bridge', call: 'submit', faults: ['drop_reply'] }]);
  });
});
