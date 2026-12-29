// An agent job that fails half way and is gone on with, over a network that loses, repeats and delays: in its worker's
// folder while that is there, in a new job when it is not, and never the same turn twice.

import { describe, expect, it } from 'vitest';
import { NectaryError, type Followup, type Job, type Run } from '../../src/protocol/index.ts';
import { runScenario, vanish, type FakeScript, type World } from '../../src/testkit/index.ts';

const SEEDS = Array.from({ length: 60 }, (_, index) => index + 1);
const WORK: Run = { kind: 'agent', instructions: 'Write it all', adapters: ['fake'] };
const MORE = 'Go on.';

const HALF: FakeScript = { output: [{ at_ms: 1_000, chunk: 'half\n' }], end: { kind: 'crash', at_ms: 40_000, error: 'out of memory' } };
const WHOLE: FakeScript = { files: [{ name: 'all.md', content: 'all\n' }], end: { kind: 'finish', at_ms: 20_000, message: 'All written.' } };
/** A job made anew for the follow-up has it in its instructions. */
const script = (job: Job, followup?: Followup): FakeScript => (followup === undefined && !(job.run.kind === 'agent' && job.run.instructions.includes(MORE)) ? HALF : WHOLE);

async function patiently<T>(fn: () => Promise<T>): Promise<T> {
  for (;;) {
    try {
      return await fn();
    } catch (error) {
      if (!(error instanceof NectaryError) || error.code !== 'unavailable') throw error;
    }
  }
}

async function settle({ bridge }: World, jobId: string) {
  for (;;) {
    const view = await patiently(() => bridge.wait(jobId));
    if (view.settled) return view;
  }
}

describe('a failed agent job gone on with', () => {
  it.each(SEEDS)('ends done, sent twice or not, with its worker there or gone, and every invariant holds (seed %i)', async (seed) => {
    let ended = '';
    const { world, queenError, violations } = await runScenario({
      seed,
      workers: 2,
      script,
      queen: async (world) => {
        const { bridge } = world;
        const { job_id } = await bridge.start({ run: WORK });
        expect((await settle(world, job_id)).state).toBe('failed');
        const holder = world.workers.find(({ worker }) => worker.holdings().length > 0);
        if (seed % 3 === 0 && holder !== undefined) vanish(holder);
        const sent = await patiently(() => bridge.send(job_id, MORE));
        const again = await patiently(() => bridge.send(job_id, MORE));
        // The worker may be found gone between the two: then the second names the new job.
        if (!again.restarted) expect(again).toEqual(sent);
        const view = await settle(world, again.job_id);
        const last = view.restarted_as ?? again.job_id;
        ended = (await settle(world, last)).state;
        await patiently(() => bridge.close(last));
        if (last !== job_id) await patiently(() => bridge.close(job_id));
      },
    });
    expect({ seed, queenError, violations }).toEqual({ seed, queenError: undefined, violations: [] });
    expect(ended).toBe('done');
    // One run that failed and one that went on: wherever, never twice.
    expect(world.workers.flatMap(({ runner }) => runner.runs)).toHaveLength(2);
  });
});
