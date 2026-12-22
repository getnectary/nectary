import { describe, expect, it } from 'vitest';
import { MAX_EVENTS_PER_CALL, MAX_WAIT_MS, MemoryStore, Node, type NodeEvent } from '../../src/node/index.ts';
import { NectaryError } from '../../src/protocol/index.ts';
import { agentJob, newKeyPair, SeededRandom, T0, uploadNotes, VirtualClock, sealerFor, type TestKey } from '../../src/testkit/index.ts';

const keys = new SeededRandom(5);
const projectA = newKeyPair(keys);
const projectB = newKeyPair(keys);
const sealed = sealerFor(newKeyPair(new SeededRandom(99)));

function setup() {
  const store = new MemoryStore();
  for (const project of [projectA, projectB]) uploadNotes(store, project.id);
  const clock = new VirtualClock(T0);
  return { store, clock, node: new Node(store, clock, new SeededRandom(11)) };
}

function submit(node: Node, project: TestKey = projectA): string {
  const draft = agentJob(project, keys);
  node.jobs.submit(sealed('job', draft, project));
  return draft.job_id;
}

/** Lets resolved promises run their callbacks; no real time passes. */
async function settle(): Promise<void> {
  for (let i = 0; i < 5; i++) await Promise.resolve();
}

/** Starts a call and records its answer once it comes, so a test can see whether it came yet. */
function watch(promise: Promise<NodeEvent[]>): { answer: NodeEvent[] | undefined } {
  const box: { answer: NodeEvent[] | undefined } = { answer: undefined };
  void promise.then((events) => (box.answer = events));
  return box;
}

describe('events', () => {
  it('returns at once the events after the cursor when there are some', async () => {
    const { node } = setup();
    const first = submit(node);
    const second = submit(node);
    expect((await node.feed.events(projectA.id, 0, MAX_WAIT_MS)).map((event) => event.job_id)).toEqual([first, second]);
    expect((await node.feed.events(projectA.id, 1, MAX_WAIT_MS)).map((event) => event.job_id)).toEqual([second]);
  });

  it('returns empty exactly when the wait runs out on the clock, and not a moment before', async () => {
    const { node, clock } = setup();
    const call = watch(node.feed.events(projectA.id, 0, 5_000));
    clock.advance(4_999);
    await settle();
    expect(call.answer).toBeUndefined();
    clock.advance(1);
    await settle();
    expect(call.answer).toEqual([]);
  });

  it('waits at most 30 seconds, however long it is asked to', async () => {
    const { node, clock } = setup();
    const call = watch(node.feed.events(projectA.id, 0, 10 * MAX_WAIT_MS));
    clock.advance(MAX_WAIT_MS);
    await settle();
    expect(call.answer).toEqual([]);
  });

  it('returns empty at once when asked not to wait', async () => {
    const { node, clock } = setup();
    expect(await node.feed.events(projectA.id, 0, 0)).toEqual([]);
    expect(clock.pending).toBe(0);
  });

  it('wakes on a new event, with that event, and leaves no timer behind', async () => {
    const { node, clock } = setup();
    const call = watch(node.feed.events(projectA.id, 0, MAX_WAIT_MS));
    clock.advance(1_000);
    const jobId = submit(node);
    await settle();
    expect(call.answer).toEqual([{ cursor: 1, at_ms: T0 + 1_000, job_id: jobId, kind: 'submitted' }]);
    const queueExpiry = 1;
    expect(clock.pending).toBe(queueExpiry);
  });

  it('wakes on a state change made by a timer', async () => {
    const { node, clock } = setup();
    const draft = agentJob(projectA, keys, { expires_at_ms: T0 + 10_000 });
    node.jobs.submit(sealed('job', draft, projectA));
    const call = watch(node.feed.events(projectA.id, 1, MAX_WAIT_MS));
    clock.advance(10_000);
    await settle();
    expect(call.answer?.map((event) => event.kind === 'state' && event.to)).toEqual(['expired']);
  });

  it('wakes every caller waiting on the project, each from its own cursor', async () => {
    const { node } = setup();
    const first = submit(node);
    const fromStart = watch(node.feed.events(projectA.id, 0, MAX_WAIT_MS));
    const fromOne = watch(node.feed.events(projectA.id, 1, MAX_WAIT_MS));
    await settle();
    expect(fromStart.answer?.map((event) => event.job_id)).toEqual([first]);
    expect(fromOne.answer).toBeUndefined();
    const second = submit(node);
    await settle();
    expect(fromOne.answer?.map((event) => event.job_id)).toEqual([second]);
  });

  it('never returns another project\'s events, nor wakes on them', async () => {
    const { node, clock } = setup();
    submit(node, projectB);
    const call = watch(node.feed.events(projectA.id, 0, 5_000));
    submit(node, projectB);
    await settle();
    expect(call.answer).toBeUndefined();
    clock.advance(5_000);
    await settle();
    expect(call.answer).toEqual([]);
  });

  it('returns the same events when asked again with the same cursor', async () => {
    const { node } = setup();
    submit(node);
    submit(node);
    const first = await node.feed.events(projectA.id, 0, 0);
    expect(await node.feed.events(projectA.id, 0, 0)).toEqual(first);
  });

  it('carries at most a bounded number of events per answer; the rest come from the next cursor', async () => {
    const { node, store } = setup();
    for (let i = 0; i <= MAX_EVENTS_PER_CALL; i++) {
      store.appendEvent(projectA.id, { at_ms: T0, job_id: `job-${i}`, kind: 'submitted' });
    }
    const page = await node.feed.events(projectA.id, 0, 0);
    expect(page).toHaveLength(MAX_EVENTS_PER_CALL);
    const rest = await node.feed.events(projectA.id, page.at(-1)!.cursor, 0);
    expect(rest.map((event) => event.job_id)).toEqual([`job-${MAX_EVENTS_PER_CALL}`]);
  });

  it.each([
    ['a negative cursor', -1, 0],
    ['a fractional cursor', 1.5, 0],
    ['a negative wait', 0, -1],
  ])('refuses %s with bad_request', (_, cursor, waitMs) => {
    const { node } = setup();
    const call = () => node.feed.events(projectA.id, cursor, waitMs);
    expect(call).toThrow(NectaryError);
    expect(call).toThrow(expect.objectContaining({ code: 'bad_request' }));
  });
});

describe('store event announcements', () => {
  it('announces an append outside a transaction at once', () => {
    const store = new MemoryStore();
    const told: string[] = [];
    store.onEvents((project) => told.push(project));
    store.appendEvent(projectA.id, { at_ms: T0, job_id: 'x', kind: 'submitted' });
    expect(told).toEqual([projectA.id]);
  });

  it('announces the events of a transaction only once it commits, once per project', () => {
    const store = new MemoryStore();
    const told: string[] = [];
    store.onEvents((project) => told.push(project));
    store.transaction(() => {
      store.appendEvent(projectA.id, { at_ms: T0, job_id: 'x', kind: 'submitted' });
      store.appendEvent(projectA.id, { at_ms: T0, job_id: 'y', kind: 'submitted' });
      expect(told).toEqual([]);
    });
    expect(told).toEqual([projectA.id]);
  });

  it('never announces events of a transaction that failed', () => {
    const store = new MemoryStore();
    const told: string[] = [];
    store.onEvents((project) => told.push(project));
    expect(() =>
      store.transaction(() => {
        store.appendEvent(projectA.id, { at_ms: T0, job_id: 'x', kind: 'submitted' });
        throw new Error('stop');
      }),
    ).toThrow('stop');
    expect(told).toEqual([]);
    store.appendEvent(projectB.id, { at_ms: T0, job_id: 'y', kind: 'submitted' });
    expect(told).toEqual([projectB.id]);
  });
});
