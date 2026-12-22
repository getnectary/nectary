import { describe, expect, it } from 'vitest';
import { applyEvent, Jobs, MemoryStore, type JobRecord } from '../../src/node/index.ts';
import { CLOCK_SKEW_MS, NectaryError, seal, type Envelope, type JobDraft } from '../../src/protocol/index.ts';
import { agentJob, newKeyPair, NOTES, SeededRandom, T0, uploadNotes, VirtualClock, sealerFor, type TestKey } from '../../src/testkit/index.ts';

const random = new SeededRandom(2);
const projectA = newKeyPair(random);
const projectB = newKeyPair(random);
const sealed = sealerFor(newKeyPair(new SeededRandom(99)));

function setup() {
  const store = new MemoryStore();
  for (const project of [projectA, projectB]) uploadNotes(store, project.id);
  const clock = new VirtualClock(T0);
  return { store, clock, jobs: new Jobs(store, clock) };
}

function jobEnvelope(overrides: Partial<JobDraft> = {}, project: TestKey = projectA): { envelope: Envelope; draft: JobDraft } {
  const draft = agentJob(project, random, overrides);
  return { envelope: sealed('job', draft, project), draft };
}

function cancelEnvelope(jobId: string, project: TestKey = projectA): Envelope {
  return seal('cancel', { job_id: jobId, project: project.id }, project);
}

function errorOf(fn: () => unknown): NectaryError {
  try {
    fn();
  } catch (error) {
    if (error instanceof NectaryError) return error;
    throw error;
  }
  throw new Error('expected a NectaryError');
}

/** Moves a stored job the way later tasks (claim, results) will, to reach states submit cannot. */
function move(store: MemoryStore, clock: VirtualClock, jobId: string, ...events: Parameters<typeof applyEvent>[3][]): JobRecord {
  let job = store.getJob(projectA.id, jobId)!;
  for (const event of events) job = applyEvent(store, clock, job, event);
  return job;
}

describe('Jobs.submit', () => {
  it('stores a new job as queued and answers with its job_id and sha256', () => {
    const { store, jobs } = setup();
    const { envelope, draft } = jobEnvelope();
    const answer = jobs.submit(envelope);
    expect(answer.job_id).toBe(draft.job_id);
    expect(answer.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(store.getJob(projectA.id, draft.job_id)).toMatchObject({
      state: 'queued',
      sha256: answer.sha256,
      attempts_used: 0,
      envelope,
    });
  });

  it('stores only the four checked envelope fields, dropping anything else sent along', () => {
    const { store, jobs } = setup();
    const { envelope, draft } = jobEnvelope();
    jobs.submit({ ...envelope, smuggled: 'x'.repeat(10_000), extra: { nested: true } });
    expect(store.getJob(projectA.id, draft.job_id)!.envelope).toEqual(envelope);
  });

  it('answers a second submit of the same job with the same answer and changes nothing', () => {
    const { store, jobs } = setup();
    const { envelope, draft } = jobEnvelope();
    const first = jobs.submit(envelope);
    const before = store.getJob(projectA.id, draft.job_id);
    expect(jobs.submit(envelope)).toEqual(first);
    expect(store.getJob(projectA.id, draft.job_id)).toEqual(before);
    expect(store.listJobs(projectA.id)).toHaveLength(1);
  });

  it('answers a repeated submit the same way even after the envelope has expired', () => {
    const { clock, jobs } = setup();
    const { envelope } = jobEnvelope();
    const first = jobs.submit(envelope);
    clock.advance(3_600_000 + CLOCK_SKEW_MS + 1);
    expect(jobs.submit(envelope)).toEqual(first);
  });

  it('refuses another job with a job_id already used, with state_conflict and the current state', () => {
    const { jobs } = setup();
    const { envelope, draft } = jobEnvelope();
    jobs.submit(envelope);
    const other = sealed('job', { ...draft, run: { kind: 'command', argv: ['true'] } }, projectA);
    const error = errorOf(() => jobs.submit(other));
    expect(error.code).toBe('state_conflict');
    expect(error.details).toEqual({ state: 'queued' });
  });

  it('refuses a job past its expiry by more than the allowed skew, with expired', () => {
    const { clock, store, jobs } = setup();
    const { envelope, draft } = jobEnvelope();
    clock.advance(3_600_000 + CLOCK_SKEW_MS + 1);
    expect(errorOf(() => jobs.submit(envelope)).code).toBe('expired');
    expect(store.getJob(projectA.id, draft.job_id)).toBeNull();
  });

  it('refuses an envelope whose signature does not verify, with bad_signature, and stores nothing', () => {
    const { store, jobs } = setup();
    const { envelope } = jobEnvelope();
    const forged = { ...envelope, key: projectB.id };
    expect(errorOf(() => jobs.submit(forged)).code).toBe('bad_signature');
    expect(store.listProjects()).toEqual([]);
  });

  it('refuses an envelope of another kind, with bad_request', () => {
    const { jobs } = setup();
    expect(errorOf(() => jobs.submit(cancelEnvelope('f'.repeat(32)))).code).toBe('bad_request');
  });

  it('keeps jobs of different projects apart even when they share a job_id', () => {
    const { store, jobs } = setup();
    const { envelope, draft } = jobEnvelope();
    jobs.submit(envelope);
    jobs.submit(jobEnvelope({ job_id: draft.job_id }, projectB).envelope);
    expect(store.getJob(projectA.id, draft.job_id)).not.toBeNull();
    expect(store.getJob(projectB.id, draft.job_id)).not.toBeNull();
  });
});

describe('Jobs.submit with blob inputs', () => {
  const missingBlob = { kind: 'blob' as const, sha256: 'c'.repeat(64), size: 3, path: 'absent.bin' };

  it('refuses a job naming a blob nobody uploaded, with missing_blobs listing it, and stores no job and no event', () => {
    const { store, jobs } = setup();
    const { envelope, draft } = jobEnvelope({ inputs: [{ kind: 'blob', sha256: NOTES.sha256, size: NOTES.size, path: NOTES.path }, missingBlob] });
    const error = errorOf(() => jobs.submit(envelope));
    expect(error.code).toBe('missing_blobs');
    expect(error.details).toEqual({ sha256: [missingBlob.sha256] });
    expect(store.getJob(projectA.id, draft.job_id)).toBeNull();
    expect(store.listEvents(projectA.id, 0)).toEqual([]);
  });

  it('asks for an archive input as for any blob: a job in clear names it by the hash it is stored under', () => {
    const { store, jobs } = setup();
    const archive = { kind: 'archive' as const, sha256: 'd'.repeat(64), size: 30, path: 'repo' };
    const { envelope, draft } = jobEnvelope({ inputs: [{ kind: 'blob', sha256: NOTES.sha256, size: NOTES.size, path: NOTES.path }, archive] });
    const error = errorOf(() => jobs.submit(envelope));
    expect(error.code).toBe('missing_blobs');
    expect(error.details).toEqual({ sha256: [archive.sha256] });
    expect(store.getJob(projectA.id, draft.job_id)).toBeNull();
  });

  it('accepts the same envelope once the missing blob is uploaded', () => {
    const store = new MemoryStore();
    const jobs = new Jobs(store, new VirtualClock(T0));
    const { envelope, draft } = jobEnvelope();
    expect(errorOf(() => jobs.submit(envelope)).code).toBe('missing_blobs');
    uploadNotes(store, projectA.id);
    expect(jobs.submit(envelope).job_id).toBe(draft.job_id);
    expect(store.getJob(projectA.id, draft.job_id)!.state).toBe('queued');
  });

  it('answers a repeat of an accepted submit with its first answer even after close deleted the blob', () => {
    const { store, jobs } = setup();
    const { envelope, draft } = jobEnvelope();
    const first = jobs.submit(envelope);
    jobs.cancel(cancelEnvelope(draft.job_id));
    jobs.close(projectA.id, draft.job_id);
    expect(store.getBlob(projectA.id, NOTES.sha256)).toBeNull();
    expect(jobs.submit(envelope)).toEqual(first);
  });

  it('does not check url and git inputs: the donor fetches those', () => {
    const { store, jobs } = setup();
    const { envelope, draft } = jobEnvelope({
      inputs: [
        { kind: 'url', url: 'https://example.org/data.csv', sha256: 'd'.repeat(64), path: 'data.csv' },
        { kind: 'git', url: 'https://example.org/r.git', commit: 'e'.repeat(40), path: 'r' },
      ],
    });
    jobs.submit(envelope);
    expect(store.getJob(projectA.id, draft.job_id)!.state).toBe('queued');
  });
});

describe('queue expiry', () => {
  it('turns a job nobody takes into expired when the clock passes its expiry, and not before', () => {
    const { clock, jobs } = setup();
    const { envelope, draft } = jobEnvelope({ expires_at_ms: T0 + 60_000 });
    jobs.submit(envelope);
    clock.advance(59_999);
    expect(jobs.status(projectA.id, draft.job_id).state).toBe('queued');
    clock.advance(1);
    const status = jobs.status(projectA.id, draft.job_id);
    expect(status.state).toBe('expired');
    expect(status.timeline).toEqual([{ at_ms: T0 + 60_000, event: 'queue_expired', from: 'queued', to: 'expired' }]);
  });

  it('leaves a job alone at its expiry when it is no longer queued', () => {
    const { store, clock, jobs } = setup();
    const { envelope, draft } = jobEnvelope({ expires_at_ms: T0 + 60_000 });
    jobs.submit(envelope);
    move(store, clock, draft.job_id, 'claim');
    clock.advance(60_000);
    expect(jobs.status(projectA.id, draft.job_id).state).toBe('leased');
  });

  it('expires a job put back in the queue after its expiry passed, once the deadline is armed again', () => {
    const { store, clock, jobs } = setup();
    const { envelope, draft } = jobEnvelope({ expires_at_ms: T0 + 60_000 });
    jobs.submit(envelope);
    move(store, clock, draft.job_id, 'claim');
    clock.advance(90_000);
    const requeued = move(store, clock, draft.job_id, 'lease_expired_retry');
    jobs.armQueueDeadline(requeued);
    clock.advance(0);
    expect(jobs.status(projectA.id, draft.job_id).state).toBe('expired');
  });
});

describe('Jobs.status', () => {
  it('gives the state, since when, for how long, and the timeline', () => {
    const { store, clock, jobs } = setup();
    const { envelope, draft } = jobEnvelope();
    jobs.submit(envelope);
    clock.advance(5_000);
    expect(jobs.status(projectA.id, draft.job_id)).toEqual({
      job_id: draft.job_id,
      state: 'queued',
      since_ms: T0,
      in_state_ms: 5_000,
      attempts_used: 0,
      timeline: [],
      waiting: { runnable_by: 0, donors: [] },
    });
    move(store, clock, draft.job_id, 'claim');
    clock.advance(2_000);
    expect(jobs.status(projectA.id, draft.job_id)).toMatchObject({
      state: 'leased',
      since_ms: T0 + 5_000,
      in_state_ms: 2_000,
      timeline: [{ at_ms: T0 + 5_000, event: 'claim', from: 'queued', to: 'leased' }],
    });
  });

  it('answers another project\'s job with not_found, the same as a job that does not exist', () => {
    const { jobs } = setup();
    const { envelope, draft } = jobEnvelope();
    jobs.submit(envelope);
    expect(errorOf(() => jobs.status(projectB.id, draft.job_id)).code).toBe('not_found');
    expect(errorOf(() => jobs.status(projectA.id, 'f'.repeat(32))).code).toBe('not_found');
  });
});

describe('Jobs.cancel', () => {
  it('cancels a queued job', () => {
    const { jobs } = setup();
    const { envelope, draft } = jobEnvelope();
    jobs.submit(envelope);
    expect(jobs.cancel(cancelEnvelope(draft.job_id))).toEqual({ job_id: draft.job_id, state: 'cancelled' });
  });

  it('cancels a job a donor holds', () => {
    const { store, clock, jobs } = setup();
    const { envelope, draft } = jobEnvelope();
    jobs.submit(envelope);
    move(store, clock, draft.job_id, 'claim', 'started');
    expect(jobs.cancel(cancelEnvelope(draft.job_id)).state).toBe('cancelled');
  });

  it('answers a second cancel the same way and adds nothing to the timeline or the events', () => {
    const { store, jobs } = setup();
    const { envelope, draft } = jobEnvelope();
    jobs.submit(envelope);
    const first = jobs.cancel(cancelEnvelope(draft.job_id));
    const events = store.listEvents(projectA.id, 0);
    const timeline = jobs.status(projectA.id, draft.job_id).timeline;
    expect(jobs.cancel(cancelEnvelope(draft.job_id))).toEqual(first);
    expect(store.listEvents(projectA.id, 0)).toEqual(events);
    expect(jobs.status(projectA.id, draft.job_id).timeline).toEqual(timeline);
  });

  it('refuses to cancel a done job, with state_conflict and the state', () => {
    const { store, clock, jobs } = setup();
    const { envelope, draft } = jobEnvelope();
    jobs.submit(envelope);
    move(store, clock, draft.job_id, 'claim', 'result_done');
    const error = errorOf(() => jobs.cancel(cancelEnvelope(draft.job_id)));
    expect(error.code).toBe('state_conflict');
    expect(error.details).toEqual({ state: 'done' });
  });

  it('does not let a project cancel another project\'s job', () => {
    const { jobs } = setup();
    const { envelope, draft } = jobEnvelope();
    jobs.submit(envelope);
    expect(errorOf(() => jobs.cancel(cancelEnvelope(draft.job_id, projectB))).code).toBe('not_found');
    expect(jobs.status(projectA.id, draft.job_id).state).toBe('queued');
  });

  it('refuses a cancel whose signature does not verify', () => {
    const { jobs } = setup();
    const { envelope, draft } = jobEnvelope();
    jobs.submit(envelope);
    const forged = { ...cancelEnvelope(draft.job_id), key: projectB.id };
    expect(errorOf(() => jobs.cancel(forged)).code).toBe('bad_signature');
  });
});

describe('Jobs.close', () => {
  it('refuses to close a queued job, with state_conflict and the state', () => {
    const { jobs } = setup();
    const { envelope, draft } = jobEnvelope();
    jobs.submit(envelope);
    const error = errorOf(() => jobs.close(projectA.id, draft.job_id));
    expect(error.code).toBe('state_conflict');
    expect(error.details).toEqual({ state: 'queued' });
  });

  it('closes a settled job, and answers a second close the same way without recording anything', () => {
    const { store, jobs } = setup();
    const { envelope, draft } = jobEnvelope();
    jobs.submit(envelope);
    jobs.cancel(cancelEnvelope(draft.job_id));
    const first = jobs.close(projectA.id, draft.job_id);
    expect(first).toEqual({ job_id: draft.job_id, state: 'closed' });
    const events = store.listEvents(projectA.id, 0);
    expect(jobs.close(projectA.id, draft.job_id)).toEqual(first);
    expect(store.listEvents(projectA.id, 0)).toEqual(events);
  });

  it('does not let a project close another project\'s job', () => {
    const { jobs } = setup();
    const { envelope, draft } = jobEnvelope();
    jobs.submit(envelope);
    jobs.cancel(cancelEnvelope(draft.job_id));
    expect(errorOf(() => jobs.close(projectB.id, draft.job_id)).code).toBe('not_found');
  });
});

describe('events', () => {
  it('announces an accepted job with one submitted event, and a repeated submit with none', () => {
    const { store, jobs } = setup();
    const { envelope, draft } = jobEnvelope();
    jobs.submit(envelope);
    jobs.submit(envelope);
    expect(store.listEvents(projectA.id, 0)).toEqual([{ cursor: 1, at_ms: T0, job_id: draft.job_id, kind: 'submitted' }]);
  });

  it('adds exactly one event per state change, matching the timeline', () => {
    const { store, clock, jobs } = setup();
    const { envelope, draft } = jobEnvelope({ expires_at_ms: T0 + 60_000 });
    jobs.submit(envelope);
    clock.advance(60_000);
    jobs.close(projectA.id, draft.job_id);
    const timeline = jobs.status(projectA.id, draft.job_id).timeline;
    const changes = store.listEvents(projectA.id, 1);
    expect(timeline.map((entry) => entry.event)).toEqual(['queue_expired', 'close']);
    expect(changes).toEqual(
      timeline.map((entry, index) => ({ ...entry, cursor: index + 2, job_id: draft.job_id, kind: 'state' })),
    );
  });

  it('puts each project\'s events only in that project\'s event list', () => {
    const { store, jobs } = setup();
    const a = jobEnvelope();
    const b = jobEnvelope({}, projectB);
    jobs.submit(a.envelope);
    jobs.submit(b.envelope);
    jobs.cancel(cancelEnvelope(b.draft.job_id, projectB));
    expect(store.listEvents(projectA.id, 0).map((event) => [event.job_id, event.kind])).toEqual([
      [a.draft.job_id, 'submitted'],
    ]);
    expect(store.listEvents(projectB.id, 0).map((event) => [event.job_id, event.kind])).toEqual([
      [b.draft.job_id, 'submitted'],
      [b.draft.job_id, 'state'],
    ]);
  });
});
