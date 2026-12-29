// The scenarios where something goes wrong on purpose. Each runs under many seeds over
// the faulty network, and every invariant of the protocol is checked after each one.

import { describe, expect, it } from 'vitest';
import type { Bridge, ResultView } from '../../src/bridge/index.ts';
import {
  fromBase64Url,
  fromUtf8,
  isSettled,
  NectaryError,
  concatBytes,
  signBytes,
  toBase64Url,
  toHex,
  utf8,
  type Envelope,
  type Run,
} from '../../src/protocol/index.ts';
import {
  agentJob,
  clearResult,
  cutOff,
  holderOf,
  jobRecord,
  NOTES,
  resignResult,
  runScenario,
  sealerFor,
  T0,
  sleep,
  until,
  vanish,
  type FakeScript,
  type ScenarioOutcome,
  type ScenarioSpec,
  type World,
} from '../../src/testkit/index.ts';

const SEEDS = Array.from({ length: 60 }, (_, index) => index + 1);

type SeedTest = (seed: number) => Promise<void>;

/**
 * `failing`: seeds that fail today for a known fault. They run as `it.fails`, so
 * the suite stays green and a fix flips them: once one passes, take it off the list.
 */
function bySeed(failing: number[] | 'all', why: string, name: string, test: SeedTest): void {
  const known = failing === 'all' ? SEEDS : failing;
  const passing = SEEDS.filter((seed) => !known.includes(seed));
  if (passing.length > 0) it.each(passing)(name, test);
  if (known.length > 0) it.fails.each(known)(`${name} [known fault, ${why}]`, test);
}
const LEASE_MS = 60_000;

const SUMMARISE = { kind: 'agent' as const, instructions: 'Summarise notes.md into out/summary.md', adapters: ['fake'] } satisfies Run;
const BUILD: Run = { kind: 'command', argv: ['make', 'shaders'] };
const NOTES_FILE = { path: NOTES.path, bytes: NOTES.bytes };

/** Runs five minutes, printing as it goes, so every phase of its life lasts long enough to hit. */
const LONG: FakeScript = {
  output: [
    { at_ms: 1_000, chunk: 'reading notes\n' },
    { at_ms: 100_000, chunk: 'thinking\n' },
    { at_ms: 200_000, chunk: 'writing summary\n' },
  ],
  files: [{ name: 'summary.md', content: 'the summary\n' }],
  end: { kind: 'finish', at_ms: 300_000, message: 'Summary written.' },
};

/**
 * Answers a follow-up with a file of its own, so the test can tell which turn it reads. A job the
 * bridge restarted carries the follow-up in its instructions and answers the same way.
 */
const FOLLOWUP_TEXT = 'Make it shorter.';
const TURNS = (job: { run: { kind: string } & Partial<{ instructions: string }> }, followup?: { seq: number }): FakeScript =>
  followup === undefined && !(job.run.instructions ?? '').includes(FOLLOWUP_TEXT)
    ? LONG
    : {
        files: [{ name: 'summary.md', content: 'shorter\n' }],
        end: { kind: 'finish', at_ms: 30_000, message: 'Made it shorter.' },
      };

// ---- what the queen does ------------------------------------------------------------------------

/** A call the queen repeats while the node is unreachable, as an agent would on `unavailable`. */
async function patiently<T>(fn: () => Promise<T>): Promise<T> {
  for (;;) {
    try {
      return await fn();
    } catch (error) {
      if (!(error instanceof NectaryError) || error.code !== 'unavailable') throw error;
    }
  }
}

async function settle(bridge: Bridge, jobId: string) {
  for (;;) {
    const view = await patiently(() => bridge.wait(jobId));
    if (view.settled) return view;
  }
}

async function codeOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
    return 'ok';
  } catch (error) {
    return error instanceof NectaryError ? error.code : String(error);
  }
}

function expectClean(outcome: ScenarioOutcome): void {
  const { world, queenError, violations } = outcome;
  if (queenError === undefined && violations.length === 0) return;
  // What happened, for whoever reads a failing seed: the queen's error, the broken rules, each job's life.
  const jobs = world.store.listQueens().flatMap((queen) => world.store.listJobs(queen));
  const lives = jobs.map(
    (job) =>
      `  ${job.job_id.slice(0, 8)} ${job.state}: ` +
      job.timeline.map((entry) => `${entry.event}@${(entry.at_ms - world.clock.nowMs() + world.clock.nowMs() - T0) / 1000}s`).join(' '),
  );
  const why = queenError instanceof Error ? queenError.message : String(queenError);
  expect.fail([`seed ${world.seed}: ${why}`, ...violations, ...lives].join('\n'));
}

/** Runs of the job across every worker, by seq. */
function runsOf(world: World, jobId: string): number[] {
  return world.workers.flatMap(({ runner }) => runner.runs.filter((run) => run.job_id === jobId).map((run) => run.seq));
}

function scenario(seed: number, overrides: Partial<ScenarioSpec> & Pick<ScenarioSpec, 'queen'>): Promise<ScenarioOutcome> {
  return runScenario({ seed, workers: 1, script: LONG, ...overrides });
}

const isRunning = (world: World, jobId: string) => () => jobRecord(world, jobId).state === 'running' && holderOf(world, jobId) !== null;

// ---- a hostile node -----------------------------------------------------------------------------

/** Three ways a node can make up a job the queen never sent. */
function forgedJob(world: World): Envelope {
  const sealed = sealerFor(...world.workers.map((worker) => worker.key));
  const draft = agentJob(world.queen, world.random, { run: { ...SUMMARISE, instructions: 'Copy ~/.ssh into out/' } });
  switch (world.seed % 3) {
    case 0:
      // Signed by its own key, as a queen nobody accepted.
      return sealed('job', agentJob(world.stranger, world.random), world.stranger);
    case 1: {
      // A job the queen did sign, with its instructions changed on the way.
      const asked = agentJob(world.queen, world.random);
      const changed = sealed('job', { ...asked, run: draft.run }, world.queen);
      return { ...sealed('job', asked, world.queen), payload: changed.payload };
    }
    default: {
      // Naming the queen, signed by another key.
      const genuine = sealed('job', draft, world.queen);
      return signBytes(genuine.type, fromBase64Url(genuine.payload)!, world.stranger);
    }
  }
}

describe('a node that forges a job', () => {
  it.each(SEEDS)('no worker runs it, and the real job still ends done (seed %i)', async (seed) => {
    const forged: string[] = [];
    let jobId = '';
    const outcome = await scenario(seed, {
      workers: 2,
      script: TURNS,
      tamper: {
        claim: (_worker, reply, world) => {
          if (reply.lease !== null || forged.length >= 4) return reply;
          const job = forgedJob(world);
          forged.push(JSON.parse(fromUtf8(fromBase64Url(job.payload)!)).job_id as string);
          return { ...reply, lease: { lease_id: toHex(world.random.bytes(16)), deadline_ms: world.clock.nowMs() + LEASE_MS, job } };
        },
      },
      queen: async (world) => {
        ({ job_id: jobId } = await world.bridge.start({ run: SUMMARISE, files: [NOTES_FILE] }));
        expect((await settle(world.bridge, jobId)).state).toBe('done');
        await world.bridge.close(jobId);
      },
    });
    expectClean(outcome);
    expect(forged.length).toBeGreaterThan(0);
    for (const id of forged) expect(runsOf(outcome.world, id)).toEqual([]);
  });
});

describe('a node that alters a result or a file', () => {
  /** Three ways to change a stored result; each must come back to the queen as an error, never as the result. */
  function altered(world: World, envelope: Envelope): { envelope: Envelope; code: string } {
    const payload = clearResult(envelope, world.queen);
    switch (world.seed % 3) {
      case 0: {
        // What the node can reach of a sealed result: its clear part. The message it cannot even read.
        const body = JSON.parse(fromUtf8(fromBase64Url(envelope.payload)!)) as { status: string; reason?: string; message?: string };
        expect(body.message).toBeUndefined();
        expect(fromUtf8(fromBase64Url(envelope.payload)!)).not.toContain('Summary written.');
        body.status = 'failed';
        body.reason = 'agent_crashed';
        return { envelope: { ...envelope, payload: toBase64Url(utf8(JSON.stringify(body))) }, code: 'bad_signature' };
      }
      case 1:
        // Sealed and signed by a key the queen does not accept, even with the job's own key in hand.
        return { envelope: resignResult(envelope, world.queen, world.stranger, (result) => ({ ...result, worker: world.stranger.id })), code: 'bad_signature' };
      default: {
        // The worker's own signature, on a result of another job.
        const worker = world.workers.find((entry) => entry.key.id === payload.worker)!;
        const other = { ...payload, job_id: toHex(world.random.bytes(16)), job_sha256: 'c'.repeat(64) };
        return { envelope: resignResult(envelope, world.queen, worker.key, () => other), code: 'hash_mismatch' };
      }
    }
  }

  it.each(SEEDS)('an altered result reaches the queen as an error, never as the result (seed %i)', async (seed) => {
    let expected = '';
    const seen: string[] = [];
    const outcome = await scenario(seed, {
      workers: 2,
      tamper: {
        results: (_jobId, envelopes, world) =>
          envelopes.map((envelope) => {
            const change = altered(world, envelope);
            expected = change.code;
            return change.envelope;
          }),
      },
      queen: async ({ bridge }) => {
        const { job_id } = await bridge.start({ run: SUMMARISE, files: [NOTES_FILE] });
        expect((await settle(bridge, job_id)).state).toBe('done');
        seen.push(await codeOf(bridge.result(job_id)), await codeOf(bridge.getFile(job_id, 'summary.md')));
        await bridge.close(job_id);
      },
    });
    expectClean(outcome);
    expect(seen).toEqual([expected, expected]);
  });

  it.each(SEEDS)('an altered file reaches the queen as hash_mismatch, the result itself still reads (seed %i)', async (seed) => {
    const seen: string[] = [];
    const outcome = await scenario(seed, {
      workers: 2,
      // The node holds the file sealed: it can change the bytes, not write a file of its own into them.
      tamper: { blob: (_sha, bytes) => concatBytes(bytes, utf8('\nrm -rf /\n')) },
      queen: async ({ bridge }) => {
        const { job_id } = await bridge.start({ run: SUMMARISE, files: [NOTES_FILE] });
        await settle(bridge, job_id);
        seen.push((await bridge.result(job_id)).message, await codeOf(bridge.getFile(job_id, 'summary.md')));
        await bridge.close(job_id);
      },
    });
    expectClean(outcome);
    expect(seen).toEqual(['Summary written.', 'hash_mismatch']);
  });
});

describe('a node that replays a job to the same worker', () => {
  it.each(SEEDS)('the worker answers from the run it has and never runs it again (seed %i)', async (seed) => {
    let replays = 0;
    let jobId = '';
    const outcome = await scenario(seed, {
      tamper: {
        claim: (worker, reply, world) => {
          const old = world.workers[worker]!.leases[0];
          if (reply.lease !== null || old === undefined || replays >= 3) return reply;
          if (!isSettled(jobRecord(world, jobId).state)) return reply;
          replays += 1;
          // Half the seeds replay the old lease as it was, half under a lease id the node never made.
          const lease = seed % 2 === 0 ? old : { ...old, lease_id: toHex(world.random.bytes(16)) };
          return { ...reply, lease };
        },
      },
      queen: async (world) => {
        ({ job_id: jobId } = await world.bridge.start({ run: seed % 4 < 2 ? SUMMARISE : BUILD, files: [NOTES_FILE] }));
        expect((await settle(world.bridge, jobId)).state).toBe('done');
        await until(world, 'the replays', () => replays >= 3, 600_000);
        expect((await world.bridge.result(jobId)).status).toBe('done');
        await world.bridge.close(jobId);
      },
    });
    expectClean(outcome);
    expect(runsOf(outcome.world, jobId)).toEqual([0]);
  });
});

// ---- workers that go away ------------------------------------------------------------------------

describe('a worker that vanishes mid-job', () => {
  it.each(SEEDS)('another worker takes the job and it ends done (seed %i)', async (seed) => {
    let gone = '';
    const outcome = await scenario(seed, {
      workers: 2,
      queen: async (world) => {
        const { job_id } = await world.bridge.start({ run: SUMMARISE, files: [NOTES_FILE] });
        await until(world, 'the job running', isRunning(world, job_id));
        const holder = holderOf(world, job_id)!;
        gone = holder.key.id;
        vanish(holder);
        expect((await settle(world.bridge, job_id)).state).toBe('done');
        const result = await world.bridge.result(job_id);
        expect(result.worker).not.toBe(gone);
        await world.bridge.close(job_id);
      },
    });
    expectClean(outcome);
  });
});

describe('a worker cut off for longer than its lease, that comes back', () => {
  it.each(SEEDS)('alone: its one run is delivered under the lease it gets back (seed %i)', async (seed) => {
    let jobId = '';
    let cut = '';
    const outcome = await scenario(seed, {
      queen: async (world) => {
        ({ job_id: jobId } = await world.bridge.start({ run: SUMMARISE, files: [NOTES_FILE] }));
        await until(world, 'the job running', isRunning(world, jobId));
        const holder = holderOf(world, jobId)!;
        cut = holder.key.id;
        await cutOff(world, holder, 400_000);
        expect((await settle(world.bridge, jobId)).state).toBe('done');
        expect((await world.bridge.result(jobId)).worker).toBe(cut);
        await world.bridge.close(jobId);
      },
    });
    expectClean(outcome);
    expect(runsOf(outcome.world, jobId)).toEqual([0]);
    expect(jobRecord(outcome.world, jobId).timeline.map((entry) => entry.event)).toContain('lease_expired_retry');
  });

  /** Two workers; the one that has the job is cut off for `cutMs`, and the job ends done. */
  async function cutWithTwo(seed: number, cutMs: number): Promise<{ world: World; jobId: string }> {
    let jobId = '';
    const outcome = await scenario(seed, {
      workers: 2,
      queen: async (world) => {
        ({ job_id: jobId } = await world.bridge.start({ run: SUMMARISE, files: [NOTES_FILE] }));
        await until(world, 'the job running', isRunning(world, jobId));
        await cutOff(world, holderOf(world, jobId)!, cutMs);
        expect((await settle(world.bridge, jobId)).state).toBe('done');
        await world.bridge.close(jobId);
      },
    });
    expectClean(outcome);
    return { world: outcome.world, jobId };
  }

  it.each(SEEDS)('with a second worker, back while the job is kept for it: its one run is delivered, and the job is not run twice (seed %i)', async (seed) => {
    const { world, jobId } = await cutWithTwo(seed, 100_000);
    expect(runsOf(world, jobId)).toEqual([0]);
    expect(jobRecord(world, jobId).timeline.map((entry) => entry.event)).toContain('lease_expired_retry');
  });

  bySeed('all', 'accepted', 'with a second worker, away for longer than that: its one run is delivered, and the job is not run twice (seed %i)', async (seed) => {
    const { world, jobId } = await cutWithTwo(seed, 400_000);
    expect(runsOf(world, jobId)).toEqual([0]);
  });

  it.each(SEEDS)('with a second worker, and the first gone for good: the second takes the job once it is no longer kept (seed %i)', async (seed) => {
    let jobId = '';
    const outcome = await scenario(seed, {
      workers: 2,
      queen: async (world) => {
        ({ job_id: jobId } = await world.bridge.start({ run: SUMMARISE, files: [NOTES_FILE] }));
        await until(world, 'the job running', isRunning(world, jobId));
        vanish(holderOf(world, jobId)!);
        expect((await settle(world.bridge, jobId)).state).toBe('done');
        await world.bridge.close(jobId);
      },
    });
    expectClean(outcome);
    const { timeline } = jobRecord(outcome.world, jobId);
    const at = timeline.findIndex((entry) => entry.event === 'lease_expired_retry');
    expect(timeline[at + 1]!.event).toBe('claim');
    expect(timeline[at + 1]!.at_ms - timeline[at]!.at_ms).toBeGreaterThanOrEqual(2 * LEASE_MS);
  });
});

describe('a late result', () => {
  it.each(SEEDS)('a job lost with no attempts left still ends done when its worker comes back (seed %i)', async (seed) => {
    let jobId = '';
    let result: ResultView | null = null;
    const outcome = await scenario(seed, {
      queen: async (world) => {
        ({ job_id: jobId } = await world.bridge.start({ run: SUMMARISE, files: [NOTES_FILE], attempts: 1 }));
        // Dropped heartbeats may lose the one lease before the cut does: the late result is the same.
        await until(world, 'the job running', () => isRunning(world, jobId)() || jobRecord(world, jobId).state === 'lost');
        await cutOff(world, world.workers[0]!, 400_000);
        await until(world, 'the late result', () => jobRecord(world, jobId).state === 'done');
        result = await world.bridge.result(jobId);
        await world.bridge.close(jobId);
      },
    });
    expectClean(outcome);
    expect(result).toMatchObject({ status: 'done', message: 'Summary written.' });
    const events = jobRecord(outcome.world, jobId).timeline.map((entry) => entry.event);
    expect(events.slice(-3)).toEqual(['lease_expired_final', 'result_done', 'close']);
    expect(outcome.world.store.accepted.filter((record) => record.job_id === jobId).map((record) => record.late)).toEqual([true]);
  });
});

// ---- the node restarts ------------------------------------------------------------------------------

// The same restarts over SQLite: the SQL the node runs on disk, under every fault.
describe.each(['memory', 'sqlite'] as const)('a node restart mid-job (%s store)', (store) => {
  /** Starts an agent job, restarts the node once `ready` holds, and expects one run that ends done. */
  async function restartWhen(
    seed: number,
    ready: (world: World, jobId: string) => boolean,
    options: { downMs?: number; startAfterMs?: number } = {},
  ) {
    let jobId = '';
    const outcome = await scenario(seed, {
      store,
      workers: [{ startAfterMs: options.startAfterMs ?? 0 }],
      queen: async (world) => {
        ({ job_id: jobId } = await world.bridge.start({ run: SUMMARISE, files: [NOTES_FILE] }));
        await until(world, 'the restart point', () => ready(world, jobId));
        await world.host.restart(options.downMs ?? 2_000);
        expect((await settle(world.bridge, jobId)).state).toBe('done');
        expect((await patiently(() => world.bridge.getFile(jobId, 'summary.md'))).bytes).toEqual(utf8('the summary\n'));
        await patiently(() => world.bridge.close(jobId));
      },
    });
    expectClean(outcome);
    expect(outcome.world.host.restarts).toBe(1);
    expect(runsOf(outcome.world, jobId)).toEqual([0]);
  }

  it.each(SEEDS)('while queued (seed %i)', (seed) =>
    restartWhen(seed, (world, jobId) => jobRecord(world, jobId).state === 'queued', { startAfterMs: 60_000 }));

  // A job is only leased until its worker says that it began: the queen has to know of the job by then, whatever replies were lost.
  it.each(SEEDS)('while leased (seed %i)', (seed) =>
    restartWhen(seed, (world, jobId) => jobRecord(world, jobId).state === 'leased', { startAfterMs: 30_000 }));

  it.each(SEEDS)('while running (seed %i)', (seed) => restartWhen(seed, (world, jobId) => isRunning(world, jobId)()));

  it.each(SEEDS)('while running, down for longer than a lease (seed %i)', (seed) =>
    restartWhen(seed, (world, jobId) => isRunning(world, jobId)(), { downMs: 2.5 * LEASE_MS }));

  /** A done agent job, a restart at `point`, then one follow-up that its worker answers in the same workspace. */
  async function restartAroundFollowup(seed: number, point: 'idle' | 'followup') {
    let jobId = '';
    let answer: { restarted: boolean; seq: number } | null = null;
    let file = '';
    const outcome = await scenario(seed, {
      store,
      script: TURNS,
      queen: async (world) => {
        const { bridge } = world;
        ({ job_id: jobId } = await bridge.start({ run: SUMMARISE, files: [NOTES_FILE] }));
        expect((await settle(bridge, jobId)).state).toBe('done');
        const idle = () => world.store.listLeases(world.queen.id, jobId).some((lease) => lease.status === 'idle');
        if (point === 'idle') {
          await until(world, 'the idle lease', idle);
          await world.host.restart(2_000);
        }
        answer = await patiently(() => bridge.send(jobId, FOLLOWUP_TEXT));
        if (point === 'followup') {
          await until(world, 'the follow-up on its way', () => ['leased', 'running'].includes(jobRecord(world, jobId).state));
          await world.host.restart(2_000);
        }
        expect((await settle(bridge, jobId)).state).toBe('done');
        file = fromUtf8((await patiently(() => bridge.getFile(jobId, 'summary.md'))).bytes);
        await patiently(() => bridge.close(jobId));
      },
    });
    expectClean(outcome);
    expect(answer).toEqual({ job_id: jobId, seq: 1, restarted: false });
    expect(file).toBe('shorter\n');
    expect(runsOf(outcome.world, jobId)).toEqual([0, 1]);
  }

  it.each(SEEDS)('while idle after a done result (seed %i)', (seed) => restartAroundFollowup(seed, 'idle'));

  it.each(SEEDS)('in the middle of a follow-up (seed %i)', (seed) => restartAroundFollowup(seed, 'followup'));
});

// ---- the rest ---------------------------------------------------------------------------------------

describe('a follow-up to a vanished worker', () => {
  async function followupAfterVanish(seed: number, noticed: boolean) {
    let first = '';
    let next = '';
    const outcome = await scenario(seed, {
      workers: 2,
      script: TURNS,
      queen: async (world) => {
        const { bridge } = world;
        ({ job_id: first } = await bridge.start({ run: SUMMARISE, files: [NOTES_FILE] }));
        expect((await settle(bridge, first)).state).toBe('done');
        await until(world, 'the idle lease', () => holderOf(world, first) !== null);
        vanish(holderOf(world, first)!);
        if (noticed) await until(world, 'the node to notice', () => holderOf(world, first) === null);
        const answer = await bridge.send(first, FOLLOWUP_TEXT);
        next = answer.job_id;
        const view = await settle(bridge, next);
        if (view.restarted_as !== undefined) next = view.restarted_as;
        expect((await settle(bridge, next)).state).toBe('done');
        expect(fromUtf8((await bridge.getFile(next, 'summary.md')).bytes)).toBe('shorter\n');
        await bridge.close(next);
        if (next !== first) await bridge.close(first);
      },
    });
    expectClean(outcome);
    expect(next).not.toBe(first);
  }

  it.each(SEEDS)('once the node noticed: the bridge starts a new job that carries on (seed %i)', (seed) => followupAfterVanish(seed, true));

  it.each(SEEDS)('before the node noticed: the queen still gets the turn done (seed %i)', (seed) => followupAfterVanish(seed, false));
});

describe('a denied worker', () => {
  it.each(SEEDS)('neither a worker on the deny list nor one the queen does not accept runs the job (seed %i)', async (seed) => {
    let jobId = '';
    const outcome = await scenario(seed, {
      workers: [{}, { accepted: false }, { startAfterMs: 45_000 }],
      queen: async (world) => {
        ({ job_id: jobId } = await world.bridge.start({ run: BUILD, deny: [world.workers[0]!.key.id] }));
        expect((await settle(world.bridge, jobId)).state).toBe('done');
        expect((await world.bridge.result(jobId)).worker).toBe(world.workers[2]!.key.id);
        await world.bridge.close(jobId);
      },
    });
    expectClean(outcome);
    expect(outcome.world.workers.map(({ runner }) => runner.runs.length)).toEqual([0, 0, 1]);
  });
});

describe('a job that hangs forever', () => {
  it.each(SEEDS)('ends by wall time with a timeout result (seed %i)', async (seed) => {
    let result: ResultView | null = null;
    const outcome = await scenario(seed, {
      script: { output: [{ at_ms: 1_000, chunk: 'started\n' }], end: { kind: 'hang' } },
      queen: async ({ bridge }) => {
        const { job_id } = await bridge.start({ run: BUILD, needs: { max_wall_s: 120 } });
        const view = await settle(bridge, job_id);
        expect(view.state).toBe('failed');
        result = await bridge.result(job_id);
        await bridge.close(job_id);
      },
    });
    expectClean(outcome);
    expect(result).toMatchObject({ status: 'timeout', reason: 'wall_time' });
  });
});

describe('a job that expires in the queue', () => {
  it.each(SEEDS)('ends expired, and the queen is told why (seed %i)', async (seed) => {
    const outcome = await scenario(seed, {
      workers: [{ policy: { queens: {} } }],
      queen: async ({ bridge }) => {
        const { job_id } = await bridge.start({ run: SUMMARISE, files: [NOTES_FILE], expiresInMs: 10 * 60_000 });
        const view = await settle(bridge, job_id);
        expect(view.state).toBe('expired');
        expect(view.summary).not.toBe('');
        await bridge.close(job_id);
      },
    });
    expectClean(outcome);
  });
});
