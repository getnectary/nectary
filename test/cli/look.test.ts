import { describe, expect, it } from 'vitest';
import { JOB_STATES } from '../../src/protocol/index.ts';
import { runCommand, type CommandFlags } from '../../src/bridge/index.ts';
import { depthOf, faceOf, markOf, MARKS, openTable, paint, paintLine, type Depth } from '../../src/cli/look.ts';
import { donorA, SUMMARISE, world } from '../bridge/world.ts';

describe('the look of the terminal', () => {
  it('takes the depth of colour from the environment, and NO_COLOR wins over everything', () => {
    expect(depthOf({})).toBe('basic');
    expect(depthOf({ COLORTERM: 'truecolor' })).toBe('true');
    expect(depthOf({ COLORTERM: '24bit' })).toBe('true');
    expect(depthOf({ COLORTERM: 'truecolor', NO_COLOR: '1' })).toBe('none');
    expect(depthOf({ NO_COLOR: '' })).toBe('basic');
    expect(depthOf({ TERM: 'dumb', COLORTERM: 'truecolor' })).toBe('none');
  });

  it('paints with the terminal\'s own colours, with the exact ones when it can, and not at all when asked', () => {
    expect(paint('x', 'bad', 'basic')).toBe('\x1b[31mx\x1b[0m');
    expect(paint('x', 'brand', 'true')).toBe('\x1b[1;38;2;200;242;58mx\x1b[0m');
    expect(paint('x', 'run', 'true')).toBe('\x1b[38;2;111;211;242mx\x1b[0m');
    expect(paint('x', 'bad', 'none')).toBe('x');
    expect(paint('x', undefined, 'true')).toBe('x');
    expect(paint('', 'bad', 'basic')).toBe('');
  });

  it('puts a mark in the margin of a row, and leaves a line with no margin as it is', () => {
    expect(paintLine({ text: '  job one', mark: 'run' }, 'none')).toBe('● job one');
    expect(paintLine({ text: '  job one', mark: 'bad', style: 'bad' }, 'basic')).toBe('\x1b[31m✕\x1b[0m\x1b[31m job one\x1b[0m');
    expect(paintLine({ text: 'Jobs', mark: 'run' }, 'none')).toBe('Jobs');
    // The width is the same with the mark as without: what was fitted to the terminal still fits.
    expect([...paintLine({ text: '  abc', mark: 'good' }, 'none')]).toHaveLength(5);
  });

  it('has a mark for every state a job can be in', () => {
    for (const state of JOB_STATES) expect(MARKS[markOf(state)]).toMatch(/^.$/u);
    expect(markOf('running')).toBe('run');
    expect(markOf('queued')).toBe('wait');
    expect(markOf('done')).toBe('good');
    expect(markOf('lost')).toBe('bad');
  });

  it('shows the open jobs as rows that fit the width, with what each last printed under it', () => {
    const jobs = [
      { job_id: 'aaaaaaaa11111111', state: 'running' as const, summary: 'Running on donor x for 6m.', reason: 'running', last_line: 'Task :jvmTest\n' },
      { job_id: 'bbbbbbbb22222222', state: 'queued' as const, summary: `Queued for 4m: ${'long '.repeat(40)}`, reason: 'donors_busy', last_line: '' },
    ];
    const shown = openTable(jobs, 'none', 60);
    const rows = shown.split('\n');
    expect(rows[0]).toBe('nectary · 2 open');
    expect(rows[2]).toBe('● running   aaaaaaaa  Running on donor x for 6m.');
    expect(rows[3]).toBe(`${' '.repeat(22)}Task :jvmTest`);
    expect(rows[4]).toMatch(/^◌ queued {4}bbbbbbbb {2}Queued for 4m: long .*…$/);
    for (const row of rows) expect([...row].length).toBeLessThanOrEqual(60);
    expect(shown.endsWith('\n')).toBe(true);
  });

  it('lets nothing a job printed move the cursor or colour the terminal', () => {
    const shown = openTable([{ job_id: 'cccccccc', state: 'running', summary: 'Running.', reason: null, last_line: '\x1b[2Jgone\x1b[31m' }], 'none', 80);
    expect(shown).not.toContain('\x1b');
    expect(shown).toContain('gone');
  });
});

/** The job commands as a person at a terminal 100 wide gets them. */
function terminal(w: ReturnType<typeof world>, depth: Depth = 'none') {
  return async (words: string[], flags: CommandFlags = {}, ms = 0) => {
    let out = '';
    let err = '';
    const code = await w.during(
      runCommand(w.bridge, words, flags, null, {
        clock: w.clock,
        cwd: '/',
        out: (data) => (out += typeof data === 'string' ? data : Buffer.from(data).toString('utf8')),
        err: (text) => (err += text),
        read: async () => '',
        face: faceOf(depth, () => 100),
      }),
      ms,
    );
    return { code, out, err };
  };
}

describe('the job commands at a terminal', () => {
  it('status and stop say the state with its mark, in the bridge\'s own words', async () => {
    const w = world();
    const { job_id } = await w.bridge.start({ run: SUMMARISE });
    expect((await terminal(w)(['status', job_id])).out).toMatch(/^◌ queued {2}Queued for 0ms\. No donor that accepts this project has been seen yet\.\n$/);
    expect((await terminal(w)(['stop', job_id])).out).toMatch(/^· cancelled {2}Cancelled /);
    expect((await terminal(w, 'basic')(['status', job_id])).out).toMatch(/^\x1b\[2m· cancelled\x1b\[0m {2}Cancelled /);
  });

  it('wait marks each state as it comes and sets the time and the margin of the output back, and exits as ever', async () => {
    const w = world();
    w.clock.after(10_000, () => w.donor(donorA));
    const { job_id } = await w.bridge.start({ run: SUMMARISE });
    const { code, out } = await terminal(w)(['wait', job_id], {}, 120_000);
    expect(code).toBe(0);
    const lines = out.trimEnd().split('\n');
    expect(lines[0]).toMatch(/^\[\+0ms\] ◌ queued {2}Queued /);
    expect(lines).toContainEqual(expect.stringMatching(/^\[\+\S+( \S+)?\] ● running {2}Running on donor /));
    expect(lines).toContain('  | reading notes');
    expect(lines.at(-1)).toMatch(/^\[\+\S+( \S+)?\] ✓ done {2}Done /);
    const coloured = world();
    coloured.donor(donorA);
    const again = await coloured.bridge.start({ run: SUMMARISE });
    expect((await terminal(coloured, 'basic')(['wait', again.job_id], {}, 120_000)).out).toContain('  \x1b[2m|\x1b[0m reading notes\n');
  });

  it('wait --json keeps its lines plain, on stderr, and its answer whole on stdout', async () => {
    const w = world();
    w.donor(donorA);
    const { job_id } = await w.bridge.start({ run: SUMMARISE });
    const { out, err } = await terminal(w, 'basic')(['wait', job_id], { json: true }, 120_000);
    expect(JSON.parse(out)).toMatchObject({ job_id, state: 'done', settled: true });
    expect(err).toMatch(/^\[\+0ms\] leased: Taken by donor /);
    expect(err).not.toContain('\x1b');
    expect((await terminal(w, 'basic')(['status', job_id], { json: true })).out).not.toContain('\x1b');
  });

  it('result marks how it ended and names its files, their sizes set back', async () => {
    const w = world();
    w.donor(donorA);
    const { job_id } = await w.bridge.start({ run: SUMMARISE });
    await w.during(w.bridge.wait(job_id, 120_000), 120_000);
    const { out } = await terminal(w)(['result', job_id]);
    expect(out).toMatch(/^✓ /);
    expect(out).toContain('\nSummary written.\n');
    expect(out).toMatch(/\nFiles:\n( {2}\S+ {2}\d+ bytes {2}[0-9a-f]{12}\n){3}$/);
    const coloured = (await terminal(w, 'basic')(['result', job_id])).out;
    expect(coloured).toContain('\x1b[32mFiles:\x1b[0m');
    expect(coloured).toMatch(/ {2}summary\.md {2}\x1b\[2m12 bytes {2}[0-9a-f]{12}\x1b\[0m\n/);
  });

  it('a failed job ends with the mark of a failure', async () => {
    const w = world({ script: { output: [], end: { kind: 'exit', at_ms: 1_000, code: 3 } } });
    w.donor(donorA);
    const { job_id } = await w.bridge.start({ run: { kind: 'command', argv: ['make'] } });
    const waited = await terminal(w)(['wait', job_id], {}, 60_000);
    expect(waited.code).toBe(1);
    expect(waited.out.trimEnd().split('\n').at(-1)).toMatch(/\] ✕ failed {2}Failed /);
    expect((await terminal(w)(['result', job_id])).out).toMatch(/^✕ /);
  });
});
