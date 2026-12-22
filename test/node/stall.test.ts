import { describe, expect, it } from 'vitest';
import { MemoryStore, Node, type NodeEvent, type Offer } from '../../src/node/index.ts';
import { seal, sha256Hex, utf8 } from '../../src/protocol/index.ts';
import { agentJob, doneResult, newKeyPair, SeededRandom, T0, uploadNotes, VirtualClock, sealerFor, type TestKey } from '../../src/testkit/index.ts';

const keys = new SeededRandom(41);
const project = newKeyPair(keys);
const donor = newKeyPair(keys);
const sealed = sealerFor(donor);

/** Short enough that a donor beating every 20 s keeps its 60 s lease all along. */
const STALL_S = 120;
const STALL_MS = STALL_S * 1000;
const BEAT_MS = 20_000;

const outBytes = utf8('summary\n');
const outFile = { name: 'summary.md', size: outBytes.length, sha256: sha256Hex(outBytes) };

const offer: Offer = {
  kinds: ['agent', 'command'],
  adapters: ['fake'],
  sandboxes: ['docker'],
  images: [],
  resources: {},
  projects: [project.id],
  free_slots: 1,
};

function setup(store = new MemoryStore(), clock = new VirtualClock(T0)) {
  uploadNotes(store, project.id);
  store.putBlob(project.id, outFile.sha256, outBytes);
  return { store, clock, node: new Node(store, clock, new SeededRandom(9)) };
}

/** A job claimed by the donor, with the donor's beat counter. */
function claimed(node: Node) {
  const draft = agentJob(project, keys, { needs: { stall_s: STALL_S } });
  const { sha256 } = node.jobs.submit(sealed('job', draft, project));
  const { lease_id } = node.leases.claim(donor.id, 'take', offer).lease!;
  let counter = 0;
  const beat = (tail: string | undefined, phase: 'starting' | 'running' = 'running') =>
    node.leases.heartbeat(donor.id, lease_id, { counter: ++counter, progress: { phase, tail } });
  return { job: { job_id: draft.job_id, sha256 }, lease_id, beat };
}

/** Beats with the same tail every 20 s for `ms`: the donor is alive, the work prints nothing. */
function quietFor(clock: VirtualClock, beat: (tail: string) => unknown, tail: string, ms: number): void {
  for (let passed = 0; passed < ms; passed += BEAT_MS) {
    const step = Math.min(BEAT_MS, ms - passed);
    clock.advance(step);
    beat(tail);
  }
}

function stallEvents(store: MemoryStore): NodeEvent[] {
  return store.listEvents(project.id, 0).filter((event) => event.kind === 'stalled' || event.kind === 'resumed');
}

function workerOf(node: Node, jobId: string) {
  return node.jobs.status(project.id, jobId).worker!;
}

function result(donorKey: TestKey, job: { job_id: string; sha256: string }) {
  return sealed('result', doneResult(donorKey, job, { files: [outFile] }), donorKey);
}

describe('stall flag', () => {
  it('flags a running job that printed nothing for stall_s, with one stalled event and the quiet time', () => {
    const { store, clock, node } = setup();
    const { job, beat } = claimed(node);
    beat('step 1');
    quietFor(clock, beat, 'step 1', STALL_MS - 1);
    expect(workerOf(node, job.job_id)).toMatchObject({ stalled: false, quiet_ms: STALL_MS - 1 });
    expect(stallEvents(store)).toEqual([]);

    quietFor(clock, beat, 'step 1', 1);
    expect(workerOf(node, job.job_id)).toMatchObject({ stalled: true, quiet_ms: STALL_MS });
    expect(stallEvents(store)).toMatchObject([{ kind: 'stalled', job_id: job.job_id, donor: donor.id, quiet_ms: STALL_MS }]);
  });

  it('emits stalled once however long the job stays quiet, and never changes its state', () => {
    const { store, clock, node } = setup();
    const { job, beat } = claimed(node);
    beat('step 1');
    quietFor(clock, beat, 'step 1', 5 * STALL_MS);
    expect(stallEvents(store).map((event) => event.kind)).toEqual(['stalled']);
    expect(node.jobs.status(project.id, job.job_id)).toMatchObject({ state: 'running', worker: { stalled: true } });
  });

  it('does not count beats that repeat the same tail as output', () => {
    const { clock, node } = setup();
    const { job, beat } = claimed(node);
    beat('same');
    quietFor(clock, beat, 'same', STALL_MS);
    expect(workerOf(node, job.job_id).stalled).toBe(true);
  });

  it('clears the flag when a new tail arrives, with one resumed event, and watches again from there', () => {
    const { store, clock, node } = setup();
    const { job, beat } = claimed(node);
    beat('step 1');
    quietFor(clock, beat, 'step 1', STALL_MS + BEAT_MS);
    clock.advance(BEAT_MS);
    beat('step 2');
    expect(workerOf(node, job.job_id)).toMatchObject({ stalled: false, quiet_ms: 0 });
    expect(stallEvents(store)).toMatchObject([
      { kind: 'stalled', quiet_ms: STALL_MS },
      { kind: 'resumed', donor: donor.id, quiet_ms: STALL_MS + 2 * BEAT_MS },
    ]);

    beat('step 3');
    expect(stallEvents(store)).toHaveLength(2);
    quietFor(clock, beat, 'step 3', STALL_MS);
    expect(stallEvents(store).map((event) => event.kind)).toEqual(['stalled', 'resumed', 'stalled']);
  });

  it('does not take a beat in another phase, or one without a tail, for output: the flag stays and nothing resumes', () => {
    const { store, clock, node } = setup();
    const { job, lease_id } = claimed(node);
    let counter = 0;
    const send = (progress: { phase: 'running' | 'collecting'; tail?: string }) =>
      node.leases.heartbeat(donor.id, lease_id, { counter: ++counter, progress });
    send({ phase: 'running', tail: 'step 1' });
    quietFor(clock, () => send({ phase: 'running', tail: 'step 1' }), '', STALL_MS);
    expect(workerOf(node, job.job_id).stalled).toBe(true);

    send({ phase: 'running' });
    send({ phase: 'collecting', tail: 'packing out/' });
    expect(workerOf(node, job.job_id)).toMatchObject({ stalled: true, quiet_ms: STALL_MS });
    expect(stallEvents(store).map((event) => event.kind)).toEqual(['stalled']);
  });

  it('keeps the flag off while output keeps changing', () => {
    const { store, clock, node } = setup();
    const { job, beat } = claimed(node);
    for (let step = 0; step < 20; step += 1) {
      clock.advance(BEAT_MS);
      beat(`step ${step}`);
    }
    expect(workerOf(node, job.job_id).stalled).toBe(false);
    expect(stallEvents(store)).toEqual([]);
  });

  it('never flags a job a donor holds but has not started, and counts from the first running beat', () => {
    const { store, clock, node } = setup();
    const { job, beat } = claimed(node);
    for (let passed = 0; passed < 2 * STALL_MS; passed += BEAT_MS) {
      clock.advance(BEAT_MS);
      beat('pulling image', 'starting');
    }
    expect(node.jobs.status(project.id, job.job_id)).toMatchObject({ state: 'leased', worker: { stalled: false } });
    expect(workerOf(node, job.job_id).quiet_ms).toBeUndefined();
    expect(stallEvents(store)).toEqual([]);

    beat('pulling image');
    quietFor(clock, beat, 'pulling image', STALL_MS - 1);
    expect(workerOf(node, job.job_id).stalled).toBe(false);
  });

  it('leaves no timer and no flag once the job settles, and a follow-up counts its own silence', () => {
    const { store, clock, node } = setup();
    const { job, lease_id, beat } = claimed(node);
    beat('step 1');
    quietFor(clock, beat, 'step 1', STALL_MS);
    node.leases.result(lease_id, result(donor, job));
    // Only the idle lease's deadline is left: no stall watch on a done job.
    expect(clock.pending).toBe(1);
    node.jobs.close(project.id, job.job_id);
    expect(clock.pending).toBe(0);
    expect(stallEvents(store).map((event) => event.kind)).toEqual(['stalled']);
  });

  it('leaves no stall timer for a running job that is cancelled', () => {
    const { clock, node } = setup();
    const { job, beat } = claimed(node);
    beat('step 1');
    node.jobs.cancel(seal('cancel', { job_id: job.job_id, project: project.id }, project));
    expect(clock.pending).toBe(0);
  });

  it('drops the stall watch when the donor goes silent and the lease runs out', () => {
    const { store, clock, node } = setup();
    const { job, beat } = claimed(node);
    beat('step 1');
    // Lease ends at 60 s, before the 120 s stall: the job is requeued, never flagged.
    clock.advance(STALL_MS * 2);
    expect(node.jobs.status(project.id, job.job_id).state).not.toBe('running');
    expect(stallEvents(store)).toEqual([]);
  });

  it('starts a follow-up with no flag, then flags it if it stays quiet', () => {
    const { store, clock, node } = setup();
    const { job, lease_id, beat } = claimed(node);
    beat('step 1');
    quietFor(clock, beat, 'step 1', STALL_MS);
    const first = node.leases.result(lease_id, result(donor, job));
    node.jobs.followup(
      sealed('followup', { job_id: job.job_id, project: project.id, seq: 1, prev_result: first.sha256, expires_at_ms: T0 + 3_600_000, instructions: 'again' }, project),
    );
    beat('step 1');
    expect(workerOf(node, job.job_id)).toMatchObject({ stalled: false, quiet_ms: 0 });
    quietFor(clock, beat, 'step 1', STALL_MS);
    expect(stallEvents(store).map((event) => event.kind)).toEqual(['stalled', 'stalled']);
  });
});

describe('stall flag across a node restart', () => {
  it('keeps a stall flagged before the restart without emitting it again', () => {
    const store = new MemoryStore();
    const before = setup(store);
    const { job, lease_id } = claimed(before.node);
    let counter = 0;
    const beatOn = (node: Node) => node.leases.heartbeat(donor.id, lease_id, { counter: ++counter, progress: { phase: 'running', tail: 'x' } });
    beatOn(before.node);
    quietFor(before.clock, () => beatOn(before.node), 'x', STALL_MS);
    expect(stallEvents(store)).toHaveLength(1);

    const clock = new VirtualClock(before.clock.nowMs() + 10_000);
    const after = setup(store, clock).node;
    after.recover();
    expect(workerOf(after, job.job_id).stalled).toBe(true);
    quietFor(clock, () => beatOn(after), 'x', STALL_MS);
    expect(stallEvents(store)).toHaveLength(1);
  });

  it('flags a job whose quiet period ran out while the node was down, once, when it comes back', () => {
    const store = new MemoryStore();
    const before = setup(store);
    const { job, lease_id } = claimed(before.node);
    before.node.leases.heartbeat(donor.id, lease_id, { counter: 1, progress: { phase: 'running', tail: 'x' } });

    const clock = new VirtualClock(T0 + STALL_MS + 5_000);
    const after = setup(store, clock).node;
    after.recover();
    expect(workerOf(after, job.job_id)).toMatchObject({ stalled: true, quiet_ms: STALL_MS + 5_000 });
    expect(stallEvents(store)).toMatchObject([{ kind: 'stalled', quiet_ms: STALL_MS + 5_000 }]);
  });

  it('flags a job that was quiet before the restart at the right time after it, not a full period later', () => {
    const store = new MemoryStore();
    const before = setup(store);
    const { job, lease_id } = claimed(before.node);
    before.node.leases.heartbeat(donor.id, lease_id, { counter: 1, progress: { phase: 'running', tail: 'x' } });

    const clock = new VirtualClock(T0 + STALL_MS / 2);
    const after = setup(store, clock).node;
    after.recover();
    expect(workerOf(after, job.job_id).stalled).toBe(false);
    // The donor stays alive with nothing new to show.
    clock.advance(STALL_MS / 4);
    after.leases.heartbeat(donor.id, lease_id, { counter: 2, progress: { phase: 'running', tail: 'x' } });
    clock.advance(STALL_MS / 4 - 1);
    expect(workerOf(after, job.job_id).stalled).toBe(false);
    clock.advance(1);
    expect(workerOf(after, job.job_id).stalled).toBe(true);
    expect(stallEvents(store)).toHaveLength(1);
  });
});

describe('stall events are safe to repeat', () => {
  it('a heartbeat sent twice after a stall emits resumed once', () => {
    const { store, clock, node } = setup();
    const { lease_id, beat } = claimed(node);
    beat('a');
    quietFor(clock, beat, 'a', STALL_MS);
    const counter = 1 + STALL_MS / BEAT_MS + 1;
    const again = { counter, progress: { phase: 'running' as const, tail: 'b' } };
    const first = node.leases.heartbeat(donor.id, lease_id, again);
    expect(node.leases.heartbeat(donor.id, lease_id, again)).toEqual(first);
    expect(stallEvents(store).map((event) => event.kind)).toEqual(['stalled', 'resumed']);
  });
});
