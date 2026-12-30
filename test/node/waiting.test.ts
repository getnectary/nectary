import { describe, expect, it } from 'vitest';
import { DEFAULT_LEASE_MS, jobPayload, MemoryStore, misfit, Node, OfferSchema, setupId, wantsDocker, type Offer, type WaitReason } from '../../src/node/index.ts';
import { explain } from '../../src/bridge/index.ts';
import { DEFAULT_WALL_S, type JobDraft } from '../../src/protocol/index.ts';
import { agentJob, doneResult, newKeyPair, SeededRandom, T0, uploadNotes, VirtualClock, sealerFor, type TestKey } from '../../src/testkit/index.ts';

const keys = new SeededRandom(23);
const queen = newKeyPair(keys);
const workerA = newKeyPair(keys);
const workerB = newKeyPair(keys);
const sealed = sealerFor(workerA, workerB);

function setup() {
  const store = new MemoryStore();
  uploadNotes(store, queen.id);
  const clock = new VirtualClock(T0);
  return { store, clock, node: new Node(store, clock, new SeededRandom(5)) };
}

function offer(overrides: Partial<Offer> = {}): Offer {
  return {
    kinds: ['agent', 'command'],
    adapters: ['fake'],
    sandboxes: ['docker'],
    images: [],
    resources: {},
    queens: [queen.id],
    free_slots: 1,
    ...overrides,
  };
}

function submit(node: Node, overrides: Partial<JobDraft> = {}) {
  const draft = agentJob(queen, keys, overrides);
  const { sha256 } = node.jobs.submit(sealed('job', draft, queen));
  return { job_id: draft.job_id, sha256 };
}

/** A worker that calls with its offer while no job is queued, so it is known and holds nothing. */
function introduce(node: Node, worker: TestKey, overrides: Partial<Offer> = {}): void {
  expect(node.leases.claim(worker.id, `hello-${worker.id}-${JSON.stringify(overrides)}`, offer(overrides)).lease).toBeNull();
}

function reasonsOf(node: Node, jobId: string): Record<string, WaitReason> {
  const waiting = node.jobs.status(queen.id, jobId).waiting!;
  return Object.fromEntries(waiting.workers.map(({ worker, reason }) => [worker, reason]));
}

describe('why a queued job waits, per known worker', () => {
  const cases: Array<[WaitReason, Partial<Offer>, Partial<JobDraft>]> = [
    ['kind_not_offered', { kinds: ['command'] }, {}],
    ['no_such_adapter', { adapters: ['other'] }, {}],
    ['sandbox_not_offered', {}, { needs: { sandbox: 'host' } }],
    ['no_such_image', {}, { needs: { image: `img@sha256:${'1'.repeat(64)}` } }],
    ['not_enough_resources', { resources: { cpu: 2 } }, { needs: { resources: { cpu: 8 } } }],
    ['not_enough_resources', {}, { needs: { resources: { gpu: true } } }],
    ['not_enough_resources', { resources: { arch: 'arm64' } }, { needs: { resources: { arch: 'amd64' } } }],
    ['not_enough_resources', {}, { needs: { resources: { arch: 'amd64' } } }],
    ['not_enough_resources', { sandboxes: ['docker', 'host'], resources: { os: 'macos' } }, { needs: { sandbox: 'host', resources: { os: 'linux' } } }],
    ['not_enough_resources', { resources: { os: 'macos' } }, { needs: { resources: { os: 'macos' } } }],
    ['not_enough_resources', { resources: { gpu: true, gpus: [{ model: 'A', memory_mb: 8_000 }] } }, { needs: { resources: { gpus: [{ memory_mb: 16_000 }] } } }],
    ['not_enough_resources', { resources: { gpu: true } }, { needs: { resources: { gpus: [{}] } } }],
    ['host_not_allowed', { egress: ['registry.example.org'] }, { needs: { egress: ['git.example.org'] } }],
    ['host_not_allowed', {}, { needs: { egress: ['git.example.org'] } }],
    ['docker_not_given', {}, { needs: { docker: true } }],
    ['docker_not_given', { docker: [workerB.id] }, { needs: { docker: true } }],
    ['queen_not_accepted', { queens: [] }, { workers: { allow: [workerA.id], deny: [] } }],
    ['denied_by_job', {}, { workers: { allow: [], deny: [workerA.id] } }],
    ['denied_by_job', {}, { workers: { allow: [workerB.id], deny: [] } }],
  ];

  for (const [reason, offerOverrides, jobOverrides] of cases) {
    it(`reports ${reason} for ${JSON.stringify({ ...offerOverrides, ...jobOverrides })}, and counts the worker out of runnable_by`, () => {
      const { node } = setup();
      introduce(node, workerA, offerOverrides);
      const job = submit(node, jobOverrides);
      expect(node.jobs.status(queen.id, job.job_id).waiting).toEqual({
        runnable_by: 0,
        workers: [{ worker: workerA.id, reason, last_seen_ms: T0, ...(reason === 'not_enough_resources' ? { missing: [expect.any(String)] } : {}) }],
      });
      expect(node.leases.claim(workerA.id, 'try', offer(offerOverrides)).lease).toBeNull();
    });
  }

  it('reports offline for a worker not heard from for a lease period, and still counts it as able to run the job', () => {
    const { node, clock } = setup();
    introduce(node, workerA);
    clock.advance(DEFAULT_LEASE_MS);
    const job = submit(node);
    expect(reasonsOf(node, job.job_id)).toEqual({ [workerA.id]: 'ready' });
    clock.advance(1);
    expect(node.jobs.status(queen.id, job.job_id).waiting).toEqual({
      runnable_by: 1,
      workers: [{ worker: workerA.id, reason: 'offline', last_seen_ms: T0 }],
    });
  });

  it('reports busy for a worker whose last claim had no free slot', () => {
    const { node } = setup();
    introduce(node, workerA, { free_slots: 0 });
    const job = submit(node);
    expect(node.jobs.status(queen.id, job.job_id).waiting).toEqual({
      runnable_by: 1,
      workers: [{ worker: workerA.id, reason: 'busy', last_seen_ms: T0 }],
    });
  });

  it('reports ready, not busy, for a worker with no free slot that still holds the job\'s work', () => {
    const { node, clock } = setup();
    const job = submit(node, { attempts: 2 });
    node.leases.claim(workerA.id, 'first', offer()).lease;
    // The worker thinks its lease is gone before the node does: its claim finds the job still leased.
    clock.advance(DEFAULT_LEASE_MS - 1);
    introduce(node, workerA, { free_slots: 0, holding: [job.job_id] });
    clock.advance(1);
    expect(node.jobs.status(queen.id, job.job_id).state).toBe('queued');
    expect(reasonsOf(node, job.job_id)).toEqual({ [workerA.id]: 'ready' });
  });

  it('reports refused_before for a worker that refused the job, and counts it out of runnable_by', () => {
    const { node } = setup();
    introduce(node, workerB);
    const job = submit(node, { attempts: 2 });
    const { lease_id } = node.leases.claim(workerA.id, 'take', offer()).lease!;
    node.leases.result(lease_id, sealed('result', doneResult(workerA, job, { status: 'refused', reason: 'policy_kind', files: [] }), workerA));
    expect(node.jobs.status(queen.id, job.job_id).waiting).toEqual({
      runnable_by: 1,
      workers: [
        { worker: workerB.id, reason: 'ready', last_seen_ms: T0 },
        { worker: workerA.id, reason: 'refused_before', refused: 'policy_kind', last_seen_ms: T0 },
      ],
    });
  });

  it('reports runnable_by 0 at once, before any time passes, when no known worker can ever run the job', () => {
    const { node } = setup();
    introduce(node, workerA, { kinds: ['command'] });
    introduce(node, workerB, { adapters: ['other'] });
    const job = submit(node);
    const status = node.jobs.status(queen.id, job.job_id);
    expect(status.in_state_ms).toBe(0);
    expect(status.waiting!.runnable_by).toBe(0);
  });

  it('says nothing of a worker that neither accepted the queen nor is named by the job', () => {
    const { node } = setup();
    introduce(node, workerA, { queens: [] });
    introduce(node, workerB);
    const job = submit(node, { workers: { allow: [workerB.id] } });
    expect(reasonsOf(node, job.job_id)).toEqual({ [workerB.id]: 'ready' });
  });

  it('reports busy for a worker that just took another job with its only slot', () => {
    const { node } = setup();
    submit(node);
    const second = submit(node);
    node.leases.claim(workerA.id, 'take', offer()).lease;
    expect(reasonsOf(node, second.job_id)).toEqual({ [workerA.id]: 'busy' });
  });

  it('gives no waiting reasons once the job is no longer queued', () => {
    const { node } = setup();
    const job = submit(node);
    node.leases.claim(workerA.id, 'take', offer()).lease;
    expect(node.jobs.status(queen.id, job.job_id).waiting).toBeUndefined();
  });
});

describe('a job that brings a setup', () => {
  const setup_ = 'apt-get install -y vlc';
  const run = { kind: 'command' as const, argv: ['true'] };
  const stranger = newKeyPair(keys);
  /** As `introduce`, for an offer too long to be part of a claim's name. */
  const meet = (node: Node, worker: TestKey, overrides: Partial<Offer>): void => expect(node.leases.claim(worker.id, `meet-${worker.id.slice(-8)}`, offer(overrides)).lease).toBeNull();

  it('goes only to a worker that runs it: any of the queen, that one by its hash, or the one its owner let that job have', () => {
    const { node } = setup();
    introduce(node, workerA);
    meet(node, workerB, { setups_for: { [queen.id]: [setupId('another')], [stranger.id]: 'any' } });
    const { job_id } = submit(node, { run, needs: { setup: setup_ } });
    expect(reasonsOf(node, job_id)).toEqual({ [workerA.id]: 'setup_not_allowed', [workerB.id]: 'setup_not_allowed' });
    expect(node.jobs.workers(queen.id).map((worker) => worker.setup)).toEqual([undefined, 'ask']);
    // The worker of before says nothing of setups: nothing its owner could say yes to, so nothing is asked of it.
    expect(node.leases.asks(workerA.id)).toEqual([]);
    expect(node.leases.asks(workerB.id)).toEqual([{ job_id, queen: queen.id, hosts: [], setup: setup_ }]);
    expect(node.leases.claim(workerB.id, 'other job', offer({ setups_for: { [queen.id]: [] }, grants: { ['f'.repeat(32)]: { setup: setupId(setup_) } } })).lease).toBeNull();
    expect(node.leases.claim(workerB.id, 'this job', offer({ setups_for: { [queen.id]: [] }, grants: { [job_id]: { setup: setupId(setup_) } } })).lease!.job).toBeDefined();
    const second = submit(node, { run, needs: { setup: setup_ } });
    expect(node.leases.claim(workerA.id, 'by hash', offer({ setups_for: { [queen.id]: [setupId(setup_)] } })).lease!.job).toBeDefined();
    const third = submit(node, { run, needs: { setup: 'a new one' } });
    expect(node.leases.claim(workerA.id, 'by hash again', offer({ setups_for: { [queen.id]: [setupId(setup_)] } })).lease).toBeNull();
    expect(node.leases.claim(workerB.id, 'any', offer({ setups_for: { [queen.id]: 'any' } })).lease!.job).toBeDefined();
    expect(node.jobs.workers(queen.id).find((worker) => worker.worker === workerB.id)!.setup).toBe('any');
    expect([second.job_id, third.job_id]).toHaveLength(2);
  });

  it('never outside Docker; an agent job and one with a GPU bring theirs as any; and what it asks is shown with the hosts and the image it lacks', () => {
    const { node } = setup();
    const any = { setups_for: { [queen.id]: 'any' as const } };
    meet(node, workerA, { ...any, sandboxes: ['docker', 'host'], resources: { gpu: true } });
    expect(reasonsOf(node, submit(node, { run, needs: { setup: setup_, sandbox: 'host' } }).job_id)).toEqual({ [workerA.id]: 'sandbox_not_offered' });
    expect(node.leases.asks(workerA.id)).toEqual([]);
    const agent = submit(node, { needs: { setup: setup_, resources: { gpu: true } } }).job_id;
    expect(reasonsOf(node, agent)).toEqual({ [workerA.id]: 'ready' });
    expect(node.leases.claim(workerA.id, 'an agent with a card', offer({ ...any, resources: { gpu: true } })).lease!.job).toBeDefined();

    const image = `rust@sha256:${'a'.repeat(64)}`;
    meet(node, workerB, { setups_for: { [queen.id]: [] } });
    const { job_id } = submit(node, { run, needs: { setup: setup_, image, egress: ['deb.example'] } });
    expect(node.leases.asks(workerB.id)).toEqual([{ job_id, queen: queen.id, hosts: ['deb.example'], image, setup: setup_ }]);
    const let_ = (grant: { egress?: string[]; image?: string; setup?: string }) => offer({ setups_for: { [queen.id]: [] }, grants: { [job_id]: grant } });
    expect(node.leases.claim(workerB.id, 'not the setup', let_({ egress: ['deb.example'], image })).lease).toBeNull();
    expect(node.leases.claim(workerB.id, 'all of it', let_({ egress: ['deb.example'], image, setup: setupId(setup_) })).lease!.job).toBeDefined();

    const waits = submit(node, { needs: { setup: setup_ } }).job_id;
    expect(node.leases.asks(workerB.id)).toEqual([{ job_id: waits, queen: queen.id, hosts: [], setup: setup_ }]);
  });
});

describe('a worker that takes any public image for a queen', () => {
  const image = `rust@sha256:${'a'.repeat(64)}`;
  const stranger = newKeyPair(keys);
  const run = { kind: 'command' as const, argv: ['true'] };

  it('is handed its command jobs with an image it does not list; one that does not say so is not', () => {
    const { node } = setup();
    introduce(node, workerA);
    introduce(node, workerB, { any_image: [stranger.id] });
    const { job_id } = submit(node, { run, needs: { image } });
    expect(reasonsOf(node, job_id)).toEqual({ [workerA.id]: 'no_such_image', [workerB.id]: 'no_such_image' });
    expect(node.leases.claim(workerB.id, 'take', offer({ any_image: [queen.id] })).lease!.job).toBeDefined();
  });

  it('tells a worker what the waiting jobs of its queens ask of it, and hands one over once its owner lets that job have it', () => {
    const { node } = setup();
    introduce(node, workerA, { egress: ['a.example'] });
    const { job_id } = submit(node, { run, needs: { image, egress: ['a.example', 'b.example'] } });
    const other = submit(node, { run, needs: { egress: ['b.example'] } });
    // One it could not run even so is not asked of it.
    submit(node, { run, needs: { egress: ['b.example'], resources: { cpu: 64 } } });
    expect(node.leases.asks(workerA.id)).toEqual([
      { job_id, queen: queen.id, hosts: ['b.example'], image },
      { job_id: other.job_id, queen: queen.id, hosts: ['b.example'] },
    ]);
    expect(node.leases.asks(workerA.id)).toEqual(node.leases.asks(workerA.id));
    expect(node.leases.asks(workerB.id)).toEqual([]);

    // Half of what it asks is not enough, and what one job was let leaves the other waiting.
    const let_ = (grant: { egress?: string[]; image?: string }) => offer({ egress: ['a.example'], grants: { [job_id]: grant } });
    expect(node.leases.claim(workerA.id, 'half', let_({ egress: ['b.example'] })).lease).toBeNull();
    expect(node.leases.claim(workerA.id, 'whole', let_({ egress: ['b.example'], image })).lease!.job).toBeDefined();
    expect(node.leases.asks(workerA.id).map((ask) => ask.job_id)).toEqual([other.job_id]);
    expect(node.leases.claim(workerB.id, 'lent', offer({ egress_for: { [stranger.id]: ['b.example'] } })).lease).toBeNull();
    expect(node.leases.claim(workerB.id, 'lent to it', offer({ egress_for: { [queen.id]: ['b.example'] } })).lease!.job).toBeDefined();
  });

  it('is not handed one with a GPU, nor an agent job', () => {
    const { node } = setup();
    const any = { any_image: [queen.id], resources: { gpu: true } };
    node.leases.claim(workerA.id, 'hello', offer(any));
    for (const overrides of [{ run, needs: { image, resources: { gpu: true } } }, { needs: { image } }]) {
      expect(reasonsOf(node, submit(node, overrides).job_id)).toEqual({ [workerA.id]: 'no_such_image' });
    }
  });
});

describe('egress in the offer', () => {
  it('hands a job that needs hosts to a worker that allows them all, or any', () => {
    for (const egress of [['git.example.org', 'registry.example.org'], 'any'] as const) {
      const { node } = setup();
      const job = submit(node, { needs: { egress: ['git.example.org'] } });
      expect(node.leases.claim(workerA.id, 'take', offer({ egress: egress as Offer['egress'] })).lease!.job).toBeDefined();
      expect(node.jobs.status(queen.id, job.job_id).state).toBe('leased');
    }
  });

  it('refuses an offer whose egress is not a list of hosts or any, with bad_request', () => {
    const { node } = setup();
    expect(() => node.leases.claim(workerA.id, 'take', offer({ egress: ['http://x'] })).lease).toThrowError(
      expect.objectContaining({ code: 'bad_request' }) as Error,
    );
  });
});

describe('status of a job a worker holds', () => {
  it('names the worker before its first heartbeat, with no beat and no progress yet', () => {
    const { node } = setup();
    const job = submit(node);
    node.leases.claim(workerA.id, 'take', offer()).lease;
    expect(node.jobs.status(queen.id, job.job_id).worker).toEqual({
      worker: workerA.id,
      last_beat_ms: null,
      progress: null,
      stalled: false,
      hold_until_ms: T0 + DEFAULT_WALL_S * 1000 + DEFAULT_LEASE_MS,
    });
  });

  it('shows what the worker last reported and when', () => {
    const { node, clock } = setup();
    const job = submit(node);
    const { lease_id } = node.leases.claim(workerA.id, 'take', offer()).lease!;
    clock.advance(1_000);
    node.leases.heartbeat(workerA.id, lease_id, { counter: 1, progress: { phase: 'running', tail: 'step 1' } });
    clock.advance(2_000);
    node.leases.heartbeat(workerA.id, lease_id, { counter: 2, progress: { phase: 'running', tail: 'step 2' } });
    clock.advance(500);
    const status = node.jobs.status(queen.id, job.job_id);
    expect(status.state).toBe('running');
    expect(status.worker).toEqual({
      worker: workerA.id,
      last_beat_ms: T0 + 3_000,
      progress: { phase: 'running', tail: 'step 2' },
      stalled: false,
      quiet_ms: 500,
      // Counted again from the first running beat.
      hold_until_ms: T0 + 1_000 + DEFAULT_WALL_S * 1000 + DEFAULT_LEASE_MS,
    });
  });

  it('keeps the first answer for a heartbeat sent twice: the repeat does not move the last beat', () => {
    const { node, clock } = setup();
    const job = submit(node);
    const { lease_id } = node.leases.claim(workerA.id, 'take', offer()).lease!;
    const beat = { counter: 1, progress: { phase: 'running' as const, tail: 'once' } };
    const first = node.leases.heartbeat(workerA.id, lease_id, beat);
    clock.advance(1_000);
    expect(node.leases.heartbeat(workerA.id, lease_id, beat)).toEqual(first);
    expect(node.jobs.status(queen.id, job.job_id).worker!.last_beat_ms).toBe(T0);
  });
});

describe('a job that asks for more time or output than a worker allows', () => {
  const SHORT: Partial<Offer> = { limits: { max_wall_s: 7200, max_out_bytes: 1_000_000 } };
  const LONG: Partial<Offer> = { limits: { max_wall_s: 28_800, max_out_bytes: 1_000_000 } };

  it('is not handed to that worker, and status says at once which limit and by how much', () => {
    const { node } = setup();
    introduce(node, workerA, SHORT);
    const job = submit(node, { needs: { sandbox: 'any', max_wall_s: 28_800, max_out_bytes: 2_000_000 } });
    expect(node.jobs.status(queen.id, job.job_id).waiting).toEqual({
      runnable_by: 0,
      workers: [
        {
          worker: workerA.id,
          reason: 'over_limits',
          over: [
            { need: 'max_wall_s', asked: 28_800, most: 7200 },
            { need: 'max_out_bytes', asked: 2_000_000, most: 1_000_000 },
          ],
          last_seen_ms: T0,
        },
      ],
    });
    expect(node.leases.claim(workerA.id, 'a', offer(SHORT)).lease).toBeNull();
    expect(node.jobs.status(queen.id, job.job_id).attempts_used).toBe(0);
  });

  it('goes to one that allows as much, and one that asks for just the limit fits', () => {
    const { node } = setup();
    submit(node, { needs: { sandbox: 'any', max_wall_s: 28_800, max_out_bytes: 1_000_000 } });
    expect(node.leases.claim(workerA.id, 'a', offer(SHORT)).lease).toBeNull();
    expect(node.leases.claim(workerB.id, 'b', offer(LONG)).lease).not.toBeNull();
  });

  it('is still handed to a worker of before, which says no limits: that one refuses it, and the reason is told', () => {
    const { node } = setup();
    const job = submit(node, { attempts: 2, needs: { sandbox: 'any', max_wall_s: 28_800 } });
    const { lease_id } = node.leases.claim(workerA.id, 'a', offer()).lease!;
    node.leases.result(lease_id, sealed('result', doneResult(workerA, job, { status: 'refused', reason: 'policy_limits', files: [] }), workerA));
    expect(node.jobs.status(queen.id, job.job_id).waiting!.workers).toEqual([{ worker: workerA.id, reason: 'refused_before', refused: 'policy_limits', last_seen_ms: T0 }]);
    expect(explain(node.jobs.status(queen.id, job.job_id), null, null).summary).toMatch(/already refused this job: the job asks for more time or output than the worker allows\.$/);
  });
});

describe('a job that asks for hardware', () => {
  const MAC: Partial<Offer> = { sandboxes: ['docker', 'host'], resources: { arch: 'arm64', os: 'macos' } };
  const PC: Partial<Offer> = { sandboxes: ['docker'], resources: { arch: 'amd64', os: 'linux', gpu: true, gpus: [{ model: 'Big', memory_mb: 24_000 }, { model: 'Small', memory_mb: 8_000 }] } };

  it('goes only to a worker that offers it, and says of the other what is missing', () => {
    const { node } = setup();
    expect(node.leases.claim(workerA.id, 'hello', offer(MAC)).lease).toBeNull();
    const job = submit(node, { needs: { sandbox: 'any', resources: { arch: 'amd64', gpus: [{ memory_mb: 16_000 }] } } });
    expect(node.jobs.status(queen.id, job.job_id).waiting!.workers[0]!.missing).toEqual(['an amd64 machine', 'a GPU with 16000 MB']);
    expect(node.leases.claim(workerA.id, 'a', offer(MAC)).lease).toBeNull();
    expect(node.leases.claim(workerB.id, 'b', offer(PC)).lease).not.toBeNull();
  });

  it('finds linux in Docker on any machine, and the machine\'s own system outside', () => {
    const takes = (needs: JobDraft['needs']) => {
      const { node } = setup();
      submit(node, { needs });
      return node.leases.claim(workerA.id, 'a', offer(MAC)).lease !== null;
    };
    expect(takes({ sandbox: 'docker', resources: { os: 'linux' } })).toBe(true);
    expect(takes({ sandbox: 'any', resources: { os: 'macos' } })).toBe(true);
    expect(takes({ sandbox: 'host', resources: { os: 'linux' } })).toBe(false);
  });

  it('gives each card it asks for one of its own, whatever order it names them in', () => {
    const takes = (gpus: Array<{ model?: string; memory_mb?: number }>) => {
      const { node } = setup();
      submit(node, { needs: { resources: { gpus } } });
      return node.leases.claim(workerA.id, 'a', offer(PC)).lease !== null;
    };
    for (const cards of [[{}, { memory_mb: 16_000 }], [{ memory_mb: 16_000 }, {}], [{}, { model: 'small' }], [{ model: 'BIG' }]]) expect(takes(cards)).toBe(true);
    for (const cards of [[{ memory_mb: 16_000 }, { memory_mb: 16_000 }], [{}, {}, {}], [{ model: 'Other' }]]) expect(takes(cards)).toBe(false);
  });
});

describe('a job that asks for a Docker of its own', () => {
  /** A queued job as the node reads it, saying `needs.docker`. */
  const asking = (overrides: Partial<JobDraft> = {}) => {
    const { node, store } = setup();
    const view = jobPayload(store.getJob(queen.id, submit(node, overrides).job_id)!);
    return { ...view, needs: { ...view.needs, docker: true } };
  };
  const fit = (job: ReturnType<typeof asking>, overrides: Partial<Offer>) => misfit(job, workerA.id, OfferSchema.parse(offer(overrides)));

  it('fits only a worker that gives one to its queen: not one that says nothing of it, nor one that gives it to another', () => {
    const stranger = newKeyPair(keys);
    expect(fit(asking(), {})).toBe('docker_not_given');
    expect(fit(asking(), { docker: [stranger.id] })).toBe('docker_not_given');
    expect(fit(asking(), { docker: [queen.id] })).toBeNull();
  });

  it('never fits outside Docker, where there is no daemon to give', () => {
    const both = { sandboxes: ['docker', 'host'] as Offer['sandboxes'], docker: [queen.id] };
    expect(fit(asking({ needs: { sandbox: 'host' } }), both)).toBe('sandbox_not_offered');
    expect(fit(asking({ needs: { sandbox: 'any' } }), { ...both, sandboxes: ['host'] })).toBe('sandbox_not_offered');
    expect(fit(asking({ needs: { sandbox: 'any' } }), both)).toBeNull();
  });

  it('a job that does not ask goes to any worker, and only true asks', () => {
    const { node, store } = setup();
    const plain = jobPayload(store.getJob(queen.id, submit(node).job_id)!);
    expect(misfit(plain, workerA.id, OfferSchema.parse(offer()))).toBeNull();
    expect([{}, { docker: false }, { docker: 'yes' }, { docker: true }].map(wantsDocker)).toEqual([false, false, false, true]);
  });

  it('workers says which workers give one, each queen told of itself alone', () => {
    const { node } = setup();
    const stranger = newKeyPair(keys);
    introduce(node, workerA, { docker: [queen.id] });
    introduce(node, workerB, { docker: [stranger.id] });
    expect(Object.fromEntries(node.jobs.workers(queen.id).map((worker) => [worker.worker, worker.docker]))).toEqual({ [workerA.id]: true, [workerB.id]: undefined });
  });
});
