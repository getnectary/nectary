import { describe, expect, it } from 'vitest';
import { fromUtf8, JobSchema, type Job } from '../../src/protocol/index.ts';
import {
  agentJob,
  FakeRunner,
  MemoryWorkspace,
  newKeyPair,
  SeededRandom,
  T0,
  VirtualClock,
  type FakeScript,
} from '../../src/testkit/index.ts';
import type { RunOutcome } from '../../src/donor/index.ts';

const keys = new SeededRandom(51);
const project = newKeyPair(keys);

function job(): Job {
  return JobSchema.parse(agentJob(project, keys));
}

function start(script: FakeScript | ((job: Job) => FakeScript)) {
  const clock = new VirtualClock(T0);
  const runner = new FakeRunner(clock, script);
  const workspace = new MemoryWorkspace();
  const output: Array<{ at_ms: number; chunk: string }> = [];
  const handle = runner.run(job(), workspace, (chunk) => output.push({ at_ms: clock.nowMs() - T0, chunk }));
  let outcome: RunOutcome | undefined;
  void handle.outcome.then((value) => (outcome = value));
  /** Moves the clock and lets the outcome promise settle. */
  const advance = async (ms: number) => {
    clock.advance(ms);
    await Promise.resolve();
  };
  return { clock, runner, workspace, output, handle, advance, outcome: () => outcome };
}

describe('fake runner', () => {
  it('delivers each output chunk at its scripted virtual time, in order', async () => {
    const run = start({
      output: [
        { at_ms: 100, chunk: 'one' },
        { at_ms: 2_500, chunk: 'two' },
        { at_ms: 2_500, chunk: 'three' },
      ],
      end: { kind: 'finish', at_ms: 3_000, message: 'ok' },
    });
    await run.advance(99);
    expect(run.output).toEqual([]);
    await run.advance(1);
    expect(run.output).toEqual([{ at_ms: 100, chunk: 'one' }]);
    await run.advance(5_000);
    expect(run.output).toEqual([
      { at_ms: 100, chunk: 'one' },
      { at_ms: 2_500, chunk: 'two' },
      { at_ms: 2_500, chunk: 'three' },
    ]);
  });

  it('finishes with exit code 0 and its message, with its files already in out/', async () => {
    const run = start({
      files: [{ name: 'summary.md', content: 'sum' }, { name: 'logs/a.txt', content: 'early', at_ms: 10 }],
      end: { kind: 'finish', at_ms: 1_000, message: 'all done' },
    });
    await run.advance(10);
    expect(run.workspace.listOut().map((file) => file.name)).toEqual(['logs/a.txt']);
    await run.advance(989);
    expect(run.outcome()).toBeUndefined();
    await run.advance(1);
    expect(run.outcome()).toEqual({ kind: 'exited', code: 0, message: 'all done' });
    expect(run.workspace.listOut().map((file) => file.name)).toEqual(['logs/a.txt', 'summary.md']);
    expect(fromUtf8(run.workspace.readOut('summary.md')!)).toBe('sum');
  });

  it('exits non-zero with the scripted code', async () => {
    const run = start({ end: { kind: 'exit', at_ms: 50, code: 2, message: 'make: *** error' } });
    await run.advance(50);
    expect(run.outcome()).toEqual({ kind: 'exited', code: 2, message: 'make: *** error' });
  });

  it('crashes with the scripted error and stops printing', async () => {
    const run = start({
      output: [{ at_ms: 10, chunk: 'before' }, { at_ms: 30, chunk: 'after' }],
      end: { kind: 'crash', at_ms: 20, error: 'segfault' },
    });
    await run.advance(100);
    expect(run.outcome()).toEqual({ kind: 'crashed', error: 'segfault' });
    expect(run.output.map((piece) => piece.chunk)).toEqual(['before']);
  });

  it('hangs forever, leaving no timer, until stopped', async () => {
    const run = start({ output: [{ at_ms: 10, chunk: 'working' }], end: { kind: 'hang' } });
    await run.advance(10);
    expect(run.clock.pending).toBe(0);
    await run.advance(1_000_000_000);
    expect(run.outcome()).toBeUndefined();
    run.handle.stop();
    await Promise.resolve();
    expect(run.outcome()).toEqual({ kind: 'stopped' });
  });

  it('stopped mid-run ends at once: nothing more printed or written, no timer left', async () => {
    const run = start({
      output: [{ at_ms: 10, chunk: 'a' }, { at_ms: 30, chunk: 'b' }],
      files: [{ name: 'out.txt', content: 'x' }],
      end: { kind: 'finish', at_ms: 50, message: 'ok' },
    });
    await run.advance(20);
    run.handle.stop();
    await run.advance(100);
    expect(run.outcome()).toEqual({ kind: 'stopped' });
    expect(run.output.map((piece) => piece.chunk)).toEqual(['a']);
    expect(run.workspace.listOut().map((file) => file.name)).toEqual([]);
    expect(run.clock.pending).toBe(0);
  });

  it('keeps the first outcome when stopped after it ended, and when stopped twice', async () => {
    const run = start({ end: { kind: 'finish', at_ms: 5, message: 'ok' } });
    await run.advance(5);
    run.handle.stop();
    run.handle.stop();
    expect(await run.handle.outcome).toEqual({ kind: 'exited', code: 0, message: 'ok' });
  });

  it('turns a file name that would leave out/ into a crash', async () => {
    const run = start({ files: [{ name: '../escape', content: 'x' }], end: { kind: 'finish', at_ms: 5, message: 'ok' } });
    await run.advance(5);
    expect(run.outcome()).toMatchObject({ kind: 'crashed' });
    expect(run.workspace.listOut().map((file) => file.name)).toEqual([]);
  });

  it('picks the script per job and records every run with its start time', async () => {
    const run = start((given) => ({ end: { kind: 'finish', at_ms: 1, message: given.job_id } }));
    await run.advance(1);
    const [only] = run.runner.runs;
    expect(run.runner.runs).toEqual([{ job_id: only!.job_id, seq: 0, started_at_ms: T0 }]);
    expect(run.outcome()).toEqual({ kind: 'exited', code: 0, message: only!.job_id });
  });

  it('gives the same output, files and outcome on every run of the same script', async () => {
    const script: FakeScript = {
      output: [{ at_ms: 1, chunk: 'x' }, { at_ms: 2, chunk: 'y' }],
      files: [{ name: 'f', content: 'z' }],
      end: { kind: 'exit', at_ms: 3, code: 1 },
    };
    const results = [];
    for (let i = 0; i < 2; i += 1) {
      const run = start(script);
      await run.advance(10);
      results.push({ output: run.output, files: run.workspace.listOut().map((file) => file.name), outcome: run.outcome() });
    }
    expect(results[1]).toEqual(results[0]);
  });
});
