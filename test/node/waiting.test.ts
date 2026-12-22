import { describe, expect, it } from 'vitest';
import { DEFAULT_LEASE_MS, MemoryStore, Node, type Offer, type WaitReason } from '../../src/node/index.ts';
import { DEFAULT_WALL_S, type JobDraft } from '../../src/protocol/index.ts';
import { agentJob, doneResult, newKeyPair, SeededRandom, T0, uploadNotes, VirtualClock, sealerFor, type TestKey } from '../../src/testkit/index.ts';

const keys = new SeededRandom(23);
const project = newKeyPair(keys);
const donorA = newKeyPair(keys);
const donorB = newKeyPair(keys);
const sealed = sealerFor(donorA, donorB);

function setup() {
  const store = new MemoryStore();
  uploadNotes(store, project.id);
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
    projects: [project.id],
    free_slots: 1,
    ...overrides,
  };
}

function submit(node: Node, overrides: Partial<JobDraft> = {}) {
  const draft = agentJob(project, keys, overrides);
  const { sha256 } = node.jobs.submit(sealed('job', draft, project));
  return { job_id: draft.job_id, sha256 };
}

/** A donor that calls with its offer while no job is queued, so it is known and holds nothing. */
function introduce(node: Node, donor: TestKey, overrides: Partial<Offer> = {}): void {
  expect(node.leases.claim(donor.id, `hello-${donor.id}-${JSON.stringify(overrides)}`, offer(overrides)).lease).toBeNull();
}

function reasonsOf(node: Node, jobId: string): Record<string, WaitReason> {
  const waiting = node.jobs.status(project.id, jobId).waiting!;
  return Object.fromEntries(waiting.donors.map(({ donor, reason }) => [donor, reason]));
}

describe('why a queued job waits, per known donor', () => {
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
    ['project_not_accepted', { projects: [] }, { donors: { allow: [donorA.id], deny: [] } }],
    ['denied_by_job', {}, { donors: { allow: [], deny: [donorA.id] } }],
    ['denied_by_job', {}, { donors: { allow: [donorB.id], deny: [] } }],
  ];

  for (const [reason, offerOverrides, jobOverrides] of cases) {
    it(`reports ${reason} for ${JSON.stringify({ ...offerOverrides, ...jobOverrides })}, and counts the donor out of runnable_by`, () => {
      const { node } = setup();
      introduce(node, donorA, offerOverrides);
      const job = submit(node, jobOverrides);
      expect(node.jobs.status(project.id, job.job_id).waiting).toEqual({
        runnable_by: 0,
        donors: [{ donor: donorA.id, reason, last_seen_ms: T0, ...(reason === 'not_enough_resources' ? { missing: [expect.any(String)] } : {}) }],
      });
      expect(node.leases.claim(donorA.id, 'try', offer(offerOverrides)).lease).toBeNull();
    });
  }

  it('reports offline for a donor not heard from for a lease period, and still counts it as able to run the job', () => {
    const { node, clock } = setup();
    introduce(node, donorA);
    clock.advance(DEFAULT_LEASE_MS);
    const job = submit(node);
    expect(reasonsOf(node, job.job_id)).toEqual({ [donorA.id]: 'ready' });
    clock.advance(1);
    expect(node.jobs.status(project.id, job.job_id).waiting).toEqual({
      runnable_by: 1,
      donors: [{ donor: donorA.id, reason: 'offline', last_seen_ms: T0 }],
    });
  });

  it('reports busy for a donor whose last claim had no free slot', () => {
    const { node } = setup();
    introduce(node, donorA, { free_slots: 0 });
    const job = submit(node);
    expect(node.jobs.status(project.id, job.job_id).waiting).toEqual({
      runnable_by: 1,
      donors: [{ donor: donorA.id, reason: 'busy', last_seen_ms: T0 }],
    });
  });

  it('reports ready, not busy, for a donor with no free slot that still holds the job\'s work', () => {
    const { node, clock } = setup();
    const job = submit(node, { attempts: 2 });
    node.leases.claim(donorA.id, 'first', offer()).lease;
    // The donor thinks its lease is gone before the node does: its claim finds the job still leased.
    clock.advance(DEFAULT_LEASE_MS - 1);
    introduce(node, donorA, { free_slots: 0, holding: [job.job_id] });
    clock.advance(1);
    expect(node.jobs.status(project.id, job.job_id).state).toBe('queued');
    expect(reasonsOf(node, job.job_id)).toEqual({ [donorA.id]: 'ready' });
  });

  it('reports refused_before for a donor that refused the job, and counts it out of runnable_by', () => {
    const { node } = setup();
    introduce(node, donorB);
    const job = submit(node, { attempts: 2 });
    const { lease_id } = node.leases.claim(donorA.id, 'take', offer()).lease!;
    node.leases.result(lease_id, sealed('result', doneResult(donorA, job, { status: 'refused', reason: 'policy_kind', files: [] }), donorA));
    expect(node.jobs.status(project.id, job.job_id).waiting).toEqual({
      runnable_by: 1,
      donors: [
        { donor: donorB.id, reason: 'ready', last_seen_ms: T0 },
        { donor: donorA.id, reason: 'refused_before', last_seen_ms: T0 },
      ],
    });
  });

  it('reports runnable_by 0 at once, before any time passes, when no known donor can ever run the job', () => {
    const { node } = setup();
    introduce(node, donorA, { kinds: ['command'] });
    introduce(node, donorB, { adapters: ['other'] });
    const job = submit(node);
    const status = node.jobs.status(project.id, job.job_id);
    expect(status.in_state_ms).toBe(0);
    expect(status.waiting!.runnable_by).toBe(0);
  });

  it('says nothing of a donor that neither accepted the project nor is named by the job', () => {
    const { node } = setup();
    introduce(node, donorA, { projects: [] });
    introduce(node, donorB);
    const job = submit(node, { donors: { allow: [donorB.id] } });
    expect(reasonsOf(node, job.job_id)).toEqual({ [donorB.id]: 'ready' });
  });

  it('reports busy for a donor that just took another job with its only slot', () => {
    const { node } = setup();
    submit(node);
    const second = submit(node);
    node.leases.claim(donorA.id, 'take', offer()).lease;
    expect(reasonsOf(node, second.job_id)).toEqual({ [donorA.id]: 'busy' });
  });

  it('gives no waiting reasons once the job is no longer queued', () => {
    const { node } = setup();
    const job = submit(node);
    node.leases.claim(donorA.id, 'take', offer()).lease;
    expect(node.jobs.status(project.id, job.job_id).waiting).toBeUndefined();
  });
});

describe('a donor that takes any public image for a project', () => {
  const image = `rust@sha256:${'a'.repeat(64)}`;
  const stranger = newKeyPair(keys);
  const run = { kind: 'command' as const, argv: ['true'] };

  it('is handed its command jobs with an image it does not list; one that does not say so is not', () => {
    const { node } = setup();
    introduce(node, donorA);
    introduce(node, donorB, { any_image: [stranger.id] });
    const { job_id } = submit(node, { run, needs: { image } });
    expect(reasonsOf(node, job_id)).toEqual({ [donorA.id]: 'no_such_image', [donorB.id]: 'no_such_image' });
    expect(node.leases.claim(donorB.id, 'take', offer({ any_image: [project.id] })).lease!.job).toBeDefined();
  });

  it('is not handed one with a GPU, nor an agent job', () => {
    const { node } = setup();
    const any = { any_image: [project.id], resources: { gpu: true } };
    node.leases.claim(donorA.id, 'hello', offer(any));
    for (const overrides of [{ run, needs: { image, resources: { gpu: true } } }, { needs: { image } }]) {
      expect(reasonsOf(node, submit(node, overrides).job_id)).toEqual({ [donorA.id]: 'no_such_image' });
    }
  });
});

describe('egress in the offer', () => {
  it('hands a job that needs hosts to a donor that allows them all, or any', () => {
    for (const egress of [['git.example.org', 'registry.example.org'], 'any'] as const) {
      const { node } = setup();
      const job = submit(node, { needs: { egress: ['git.example.org'] } });
      expect(node.leases.claim(donorA.id, 'take', offer({ egress: egress as Offer['egress'] })).lease!.job).toBeDefined();
      expect(node.jobs.status(project.id, job.job_id).state).toBe('leased');
    }
  });

  it('refuses an offer whose egress is not a list of hosts or any, with bad_request', () => {
    const { node } = setup();
    expect(() => node.leases.claim(donorA.id, 'take', offer({ egress: ['http://x'] })).lease).toThrowError(
      expect.objectContaining({ code: 'bad_request' }) as Error,
    );
  });
});

describe('status of a job a donor holds', () => {
  it('names the donor before its first heartbeat, with no beat and no progress yet', () => {
    const { node } = setup();
    const job = submit(node);
    node.leases.claim(donorA.id, 'take', offer()).lease;
    expect(node.jobs.status(project.id, job.job_id).worker).toEqual({
      donor: donorA.id,
      last_beat_ms: null,
      progress: null,
      stalled: false,
      hold_until_ms: T0 + DEFAULT_WALL_S * 1000 + DEFAULT_LEASE_MS,
    });
  });

  it('shows what the donor last reported and when', () => {
    const { node, clock } = setup();
    const job = submit(node);
    const { lease_id } = node.leases.claim(donorA.id, 'take', offer()).lease!;
    clock.advance(1_000);
    node.leases.heartbeat(donorA.id, lease_id, { counter: 1, progress: { phase: 'running', tail: 'step 1' } });
    clock.advance(2_000);
    node.leases.heartbeat(donorA.id, lease_id, { counter: 2, progress: { phase: 'running', tail: 'step 2' } });
    clock.advance(500);
    const status = node.jobs.status(project.id, job.job_id);
    expect(status.state).toBe('running');
    expect(status.worker).toEqual({
      donor: donorA.id,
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
    const { lease_id } = node.leases.claim(donorA.id, 'take', offer()).lease!;
    const beat = { counter: 1, progress: { phase: 'running' as const, tail: 'once' } };
    const first = node.leases.heartbeat(donorA.id, lease_id, beat);
    clock.advance(1_000);
    expect(node.leases.heartbeat(donorA.id, lease_id, beat)).toEqual(first);
    expect(node.jobs.status(project.id, job.job_id).worker!.last_beat_ms).toBe(T0);
  });
});

describe('a job that asks for hardware', () => {
  const MAC: Partial<Offer> = { sandboxes: ['docker', 'host'], resources: { arch: 'arm64', os: 'macos' } };
  const PC: Partial<Offer> = { sandboxes: ['docker'], resources: { arch: 'amd64', os: 'linux', gpu: true, gpus: [{ model: 'Big', memory_mb: 24_000 }, { model: 'Small', memory_mb: 8_000 }] } };

  it('goes only to a donor that offers it, and says of the other what is missing', () => {
    const { node } = setup();
    expect(node.leases.claim(donorA.id, 'hello', offer(MAC)).lease).toBeNull();
    const job = submit(node, { needs: { sandbox: 'any', resources: { arch: 'amd64', gpus: [{ memory_mb: 16_000 }] } } });
    expect(node.jobs.status(project.id, job.job_id).waiting!.donors[0]!.missing).toEqual(['an amd64 machine', 'a GPU with 16000 MB']);
    expect(node.leases.claim(donorA.id, 'a', offer(MAC)).lease).toBeNull();
    expect(node.leases.claim(donorB.id, 'b', offer(PC)).lease).not.toBeNull();
  });

  it('finds linux in Docker on any machine, and the machine\'s own system outside', () => {
    const takes = (needs: JobDraft['needs']) => {
      const { node } = setup();
      submit(node, { needs });
      return node.leases.claim(donorA.id, 'a', offer(MAC)).lease !== null;
    };
    expect(takes({ sandbox: 'docker', resources: { os: 'linux' } })).toBe(true);
    expect(takes({ sandbox: 'any', resources: { os: 'macos' } })).toBe(true);
    expect(takes({ sandbox: 'host', resources: { os: 'linux' } })).toBe(false);
  });

  it('gives each card it asks for one of its own, whatever order it names them in', () => {
    const takes = (gpus: Array<{ model?: string; memory_mb?: number }>) => {
      const { node } = setup();
      submit(node, { needs: { resources: { gpus } } });
      return node.leases.claim(donorA.id, 'a', offer(PC)).lease !== null;
    };
    for (const cards of [[{}, { memory_mb: 16_000 }], [{ memory_mb: 16_000 }, {}], [{}, { model: 'small' }], [{ model: 'BIG' }]]) expect(takes(cards)).toBe(true);
    for (const cards of [[{ memory_mb: 16_000 }, { memory_mb: 16_000 }], [{}, {}, {}], [{ model: 'Other' }]]) expect(takes(cards)).toBe(false);
  });
});
