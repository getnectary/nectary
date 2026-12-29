import { describe, expect, it } from 'vitest';
import { fromUtf8, type Run } from '../../src/protocol/index.ts';
import { NOTES, runScenario, type FakeScript, type ScenarioOutcome, type World } from '../../src/testkit/index.ts';

/** Fewer than in process: each seed opens real sockets. */
const SEEDS = Array.from({ length: 100 }, (_, index) => index + 1);

const SUMMARISE: Run = { kind: 'agent', instructions: 'Summarise notes.md into out/summary.md', adapters: ['fake'] };
const BUILD: Run = { kind: 'command', argv: ['make', 'shaders'] };

const SUMMARY: FakeScript = {
  output: [
    { at_ms: 1_000, chunk: 'reading notes\n' },
    { at_ms: 30_000, chunk: 'writing summary\n' },
  ],
  files: [{ name: 'summary.md', content: 'the summary\n' }],
  end: { kind: 'finish', at_ms: 50_000, message: 'Summary written.' },
};

const SHADERS: FakeScript = {
  output: [
    { at_ms: 5_000, chunk: 'compiling 1/2\n' },
    { at_ms: 60_000, chunk: 'compiling 2/2\n' },
  ],
  files: [{ name: 'shaders.pak', content: 'packed shaders' }],
  end: { kind: 'exit', at_ms: 120_000, code: 0, message: 'built 2 shaders' },
};

/** What the queen saw, for the test to check once the scenario is over. */
interface Seen {
  status?: string;
  message?: string;
  file?: string;
}

/** The plain queen: start, wait until settled, read the result and its file, close. */
function plainQueen(run: Run, fileName: string, seen: Seen, files = [{ path: NOTES.path, bytes: NOTES.bytes }]) {
  return async ({ bridge }: World) => {
    const { job_id } = await bridge.start({ run, files });
    while (!(await bridge.wait(job_id)).settled);
    const result = await bridge.result(job_id);
    seen.status = result.status;
    seen.message = result.message;
    seen.file = fromUtf8((await bridge.getFile(job_id, fileName)).bytes);
    await bridge.close(job_id);
  };
}

function expectClean(outcome: ScenarioOutcome): void {
  expect({ seed: outcome.world.seed, queenError: outcome.queenError, violations: outcome.violations }).toEqual({
    seed: outcome.world.seed,
    queenError: undefined,
    violations: [],
  });
}

describe('plain scenarios over real HTTP on 127.0.0.1, on a faulty network', () => {
  it.each(SEEDS)('an agent job ends done, with its file, and every invariant holds (seed %i)', async (seed) => {
    const seen: Seen = {};
    const outcome = await runScenario({ seed, http: true, workers: 2, script: SUMMARY, queen: plainQueen(SUMMARISE, 'summary.md', seen) });
    expectClean(outcome);
    expect(seen).toEqual({ status: 'done', message: 'Summary written.', file: 'the summary\n' });
    expect(outcome.world.transport.log.some((crossing) => crossing.faults.length > 0)).toBe(true);
  });

  it.each(SEEDS)('a command job ends done, with its file, and every invariant holds (seed %i)', async (seed) => {
    const seen: Seen = {};
    const outcome = await runScenario({ seed, http: true, workers: 2, script: SHADERS, queen: plainQueen(BUILD, 'shaders.pak', seen, []) });
    expectClean(outcome);
    expect(seen).toEqual({ status: 'done', message: 'built 2 shaders', file: 'packed shaders' });
  });

  it('runs a job longer than a session lasts: every client opens new sessions by itself', async () => {
    const LONG: FakeScript = { ...SHADERS, end: { kind: 'exit', at_ms: 90 * 60_000, code: 0, message: 'built 2 shaders' } };
    let message = '';
    const outcome = await runScenario({
      seed: 1,
      http: true,
      workers: 1,
      script: LONG,
      queen: async ({ bridge }) => {
        const { job_id } = await bridge.start({ run: BUILD, needs: { max_wall_s: 7_000 } });
        while (!(await bridge.wait(job_id)).settled);
        message = (await bridge.result(job_id)).message;
        await bridge.close(job_id);
      },
    });
    expectClean(outcome);
    expect(message).toBe('built 2 shaders');
    // One session each for the bridge and the worker would end after an hour: both renewed.
    expect(outcome.world.server!.opened).toBeGreaterThanOrEqual(4);
  });
});
