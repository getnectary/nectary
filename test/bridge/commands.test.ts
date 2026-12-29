import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { EXIT, MemoryJournal, OutputLines, runCommand, type Bridge, type CommandFlags } from '../../src/bridge/index.ts';
import { readArchive } from '../../src/protocol/index.ts';
import type { FakeScript } from '../../src/testkit/index.ts';
import { workerA, workerB, folderOf, queen, SUMMARISE, world } from './world.ts';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function folder(): string {
  const dir = mkdtempSync(join(tmpdir(), 'nectary-commands-'));
  dirs.push(dir);
  return dir;
}

function shell(w: ReturnType<typeof world>, options: { cwd?: string; stdin?: string; bridge?: Bridge; own?: string[] } = {}) {
  const run = async (words: string[], flags: CommandFlags = {}, argv: string[] | null = null, ms = 0) => {
    let out = '';
    let err = '';
    const code = await w.during(
      runCommand(options.bridge ?? w.bridge, words, flags, argv, {
        clock: w.clock,
        cwd: options.cwd ?? '/',
        ...(options.own === undefined ? {} : { own: options.own }),
        out: (data) => (out += typeof data === 'string' ? data : Buffer.from(data).toString('utf8')),
        err: (text) => (err += text),
        read: async (path) => (path === '-' ? (options.stdin ?? '') : readFileSync(path, 'utf8')),
      }),
      ms,
    );
    return { code, out, err };
  };
  return run;
}

const ending = (end: FakeScript['end'], output: FakeScript['output'] = []): FakeScript => ({ output, end });

describe('commands: wait', () => {
  it('prints state changes and each new line of the work once, and exits 0 when the job is done', async () => {
    const w = world();
    w.clock.after(10_000, () => w.worker(workerA));
    const { job_id } = await w.bridge.start({ run: SUMMARISE });
    const { code, out } = await shell(w)(['wait', job_id], {}, null, 120_000);
    expect(code).toBe(EXIT.ok);
    expect(out.match(/\| reading notes/g)).toHaveLength(1);
    expect(out.match(/\| writing summary/g)).toHaveLength(1);
    const states = out.split('\n').flatMap((line) => /^\[\+[^\]]+\] (\w+):/.exec(line)?.[1] ?? []);
    expect(states[0]).toBe('queued');
    expect(states.at(-1)).toBe('done');
    expect(states.filter((state) => state === 'done')).toHaveLength(1);
  });

  it('prints what the work printed after the last look, and all of it for a job that was over before the first', async () => {
    const w = world({ script: ending({ kind: 'exit', at_ms: 900, code: 0 }, [{ at_ms: 100, chunk: 'compiling\n' }, { at_ms: 800, chunk: 'no line end' }]) });
    w.worker(workerA);
    const { job_id } = await w.bridge.start({ run: { kind: 'command', argv: ['make'] } });
    const { code, out } = await shell(w)(['wait', job_id], {}, null, 60_000);
    expect(code).toBe(EXIT.ok);
    expect(out.match(/\| compiling/g)).toHaveLength(1);
    expect(out.match(/\| no line end/g)).toHaveLength(1);
    expect(out.indexOf('| no line end')).toBeLessThan(out.indexOf('] done:'));

    const again = await shell(w)(['wait', job_id], {}, null, 1_000);
    expect(again.out.match(/\| compiling/g)).toHaveLength(1);
    expect((await shell(w)(['logs', job_id])).out).toBe('compiling\nno line end\n');
  });

  it('says how the job ended by its exit code', async () => {
    const failed = world({ script: ending({ kind: 'exit', at_ms: 1_000, code: 3 }) });
    failed.worker(workerA);
    const a = await failed.bridge.start({ run: { kind: 'command', argv: ['make'] } });
    expect((await shell(failed)(['wait', a.job_id], {}, null, 60_000)).code).toBe(EXIT.failed);

    const w = world();
    const expired = await w.bridge.start({ run: SUMMARISE, expiresInMs: 30_000 });
    expect((await shell(w)(['wait', expired.job_id], {}, null, 60_000)).code).toBe(EXIT.expired);
    const stopped = await w.bridge.start({ run: SUMMARISE });
    await w.bridge.stop(stopped.job_id);
    expect((await shell(w)(['wait', stopped.job_id])).code).toBe(EXIT.cancelled);
    await w.bridge.close(stopped.job_id);
    expect((await shell(w)(['wait', stopped.job_id])).code).toBe(EXIT.closed);
  });

  it('exits 7 when --max-s passes first, leaving the job as it is', async () => {
    const w = world();
    const { job_id } = await w.bridge.start({ run: SUMMARISE });
    expect((await shell(w)(['wait', job_id], { 'max-s': '12' }, null, 12_000)).code).toBe(EXIT.unsettled);
    expect((await w.bridge.status(job_id)).state).toBe('queued');
  });

  it('says every minute that a silent job is still there', async () => {
    const w = world({ script: ending({ kind: 'finish', at_ms: 200_000, message: 'ok' }) });
    w.worker(workerA);
    const { job_id } = await w.bridge.start({ run: SUMMARISE });
    const { out } = await shell(w)(['wait', job_id], {}, null, 300_000);
    expect(out.match(/\] running: /g)!.length).toBeGreaterThanOrEqual(3);
    expect(out.match(/\] running: /g)!.length).toBeLessThanOrEqual(5);
  });

  it('waits for a node that is away far past the retries, says so once, and ends with the job', async () => {
    const w = world();
    w.worker(workerA);
    const { job_id } = await w.bridge.start({ run: SUMMARISE });
    w.link.reachable = false;
    w.clock.after(600_000, () => (w.link.reachable = true));
    const { code, out } = await shell(w)(['wait', job_id], {}, null, 900_000);
    expect(code).toBe(EXIT.ok);
    expect(out.match(/does not answer/g)).toHaveLength(1);
    expect(out.match(/answers again/g)).toHaveLength(1);
  });

  it('follows the job that carries on a lost one', async () => {
    const w = world({ journal: new MemoryJournal() });
    const a = w.worker(workerA);
    const { job_id } = await w.bridge.start({ run: SUMMARISE });
    await w.during(w.bridge.wait(job_id, 120_000), 120_000);
    a.worker.stop();
    a.link.reachable = false;
    await w.bridge.send(job_id, 'Add a title.');
    w.clock.after(200_000, () => w.worker(workerB));
    // Another process on the same journal: it learns of the follow-up from there.
    const { code, out } = await shell(w, { bridge: w.bridgeOver() })(['wait', job_id], {}, null, 600_000);
    expect(code).toBe(EXIT.ok);
    const next = /carried on as job ([0-9a-f]{32})/.exec(out)![1]!;
    expect((await w.bridge.status(job_id)).restarted_as).toBe(next);
    expect(w.store.listJobs(queen.id)).toHaveLength(2);
  });

  it('with --json prints only the answer of the MCP tool to stdout, and the progress to stderr', async () => {
    const w = world();
    w.worker(workerA);
    const { job_id } = await w.bridge.start({ run: SUMMARISE });
    const { out, err } = await shell(w)(['wait', job_id], { json: true }, null, 120_000);
    expect(JSON.parse(out)).toEqual(await w.bridge.wait(job_id, 0).then((view) => ({ ...view, in_state_ms: expect.any(Number), summary: expect.any(String) })));
    expect(err).toContain('| reading notes');
  });
});

describe('two bridges on one journal', () => {
  it('that find the same job lost at the same time carry it on in one new job', async () => {
    const w = world({ journal: new MemoryJournal() });
    const a = w.worker(workerA);
    const { job_id } = await w.bridge.start({ run: SUMMARISE });
    await w.during(w.bridge.wait(job_id, 120_000), 120_000);
    a.worker.stop();
    a.link.reachable = false;
    await w.bridge.send(job_id, 'Add a title.');
    const other = w.bridgeOver();
    await w.clock.advanceAsync(120_000);
    const views = await Promise.all([w.bridge.status(job_id), other.status(job_id)]);
    expect(views[0]!.state).toBe('lost');
    expect(views[0]!.restarted_as).toBeDefined();
    expect(views[1]!.restarted_as).toBe(views[0]!.restarted_as);
    expect(w.store.listJobs(queen.id)).toHaveLength(2);
  });
});

describe('commands: start to close', () => {
  it('starts an agent job with instructions from stdin and a file put where asked', async () => {
    const dir = folder();
    writeFileSync(join(dir, 'notes.md'), 'some notes\n');
    const w = world();
    const run = shell(w, { cwd: dir, stdin: '--not a flag\nSummarise it' });
    const { code, out } = await run(['start'], { agent: 'fake,other', instructions: '-', file: ['notes.md=in/notes.md'], needs: '{"stall_s":60}' });
    expect(code).toBe(0);
    const job = w.jobOf(out.trim());
    expect(job.run).toEqual({ kind: 'agent', adapters: ['fake', 'other'], instructions: '--not a flag\nSummarise it' });
    expect(job.inputs).toMatchObject([{ kind: 'blob', path: 'in/notes.md' }]);
    expect(job.needs.stall_s).toBe(60);
  });

  it('passes with --context what the agent is to work by, says when there is none, and refuses it for a command', async () => {
    const dir = folder();
    writeFileSync(join(dir, 'AGENTS.md'), 'rules\n');
    const w = world();
    w.worker(workerA);
    await w.clock.advanceAsync(1_000);
    const run = shell(w, { cwd: dir, stdin: 'Do it' });
    const given = await run(['start'], { agent: 'fake', instructions: '-', context: ['AGENTS.md', 'AGENTS.md=api/AGENTS.md'] });
    expect(given).toMatchObject({ code: 0, err: '' });
    expect(w.jobOf(given.out.trim()).run).toMatchObject({ context: ['context/AGENTS.md', 'context/api/AGENTS.md'] });
    expect((await run(['status', given.out.trim()])).out).toContain('context: context/AGENTS.md, context/api/AGENTS.md\n');
    const none = await run(['start'], { agent: 'fake', instructions: '-' });
    expect(none).toMatchObject({ code: 0, err: expect.stringContaining('--context AGENTS.md') });
    expect((await run(['status', none.out.trim()])).out).toContain('context: none\n');
    expect(await run(['start'], { context: ['AGENTS.md'] }, ['make'])).toMatchObject({ code: 2, err: expect.stringContaining('--context is for an agent job') });
  });

  it('starts a command job from the words after --, and the same request id gets the same job', async () => {
    const w = world();
    const first = await shell(w)(['start'], { 'request-id': 'b1' }, ['make', '--json', 'all']);
    const second = await shell(w)(['start'], { 'request-id': 'b1' }, ['make', '--json', 'all']);
    expect(second.out).toBe(first.out);
    expect(w.jobOf(first.out.trim()).run).toEqual({ kind: 'command', argv: ['make', '--json', 'all'] });
  });

  it('passes each --ref as an input the worker fetches itself, and refuses one that is not JSON', async () => {
    const w = world();
    const git = { kind: 'git', url: 'https://example.org/repo.git', commit: 'a'.repeat(40), path: 'repo' };
    const { code, out } = await shell(w)(['start'], { ref: [JSON.stringify(git)], needs: '{"egress":["example.org"]}' }, ['make']);
    expect(code).toBe(0);
    expect(w.jobOf(out.trim()).inputs).toEqual([git]);
    const bad = await shell(w)(['start'], { ref: ['{not json'] }, ['make']);
    expect(bad.code).toBe(2);
    expect(bad.err).toContain('--ref is not JSON');
  });

  it('leaves what --exclude names out of every folder of that start, and a file passed by itself alone', async () => {
    const dir = folder();
    for (const path of ['a/.git', 'a/build/tmp', 'b/.git']) mkdirSync(join(dir, path), { recursive: true });
    for (const path of ['a/.git/config', 'a/build/tmp/x.o', 'a/build/app', 'b/.git/config', 'b/main.c', '.git-notes']) writeFileSync(join(dir, path), 'x');
    const w = world();
    const { code, out, err } = await shell(w, { cwd: dir })(['start'], { file: ['a', 'b=in/b', '.git-notes'], exclude: ['.git', 'build/tmp', '.git-notes'] }, ['make']);
    // Named in no folder: said, so that a name written wrong is not taken for one that left something out.
    expect([code, err]).toEqual([0, '--exclude named what no folder has: .git-notes\n']);
    const paths = (at: string) => readArchive(folderOf(w, out.trim(), at)).map((entry) => entry.path);
    expect(paths('a')).toEqual(['build', 'build/app']);
    expect(paths('in/b')).toEqual(['main.c']);
    expect(w.jobOf(out.trim()).inputs.map((input) => input.path).sort()).toEqual(['.git-notes', 'a', 'in/b']);

    const alone = await shell(w)(['start'], { exclude: ['.git'] }, ['make']);
    expect(alone).toMatchObject({ code: 2, err: expect.stringContaining('--exclude is for the folders passed with --file') });
  });

  it('says which links of a folder were not sent, and how many when there are more than it lists; stdout is the job id alone', async () => {
    const dir = folder();
    mkdirSync(join(dir, 'repo'));
    writeFileSync(join(dir, 'repo', 'a.txt'), 'a');
    symlinkSync('a.txt', join(dir, 'repo', 'link-00'));
    const w = world();
    const one = await shell(w, { cwd: dir })(['start'], { file: ['repo'] }, ['make']);
    expect(one.out).toMatch(/^[0-9a-f]{32}\n$/);
    expect(one.err).toBe('not sent, being neither a file nor a folder:\n  repo/link-00\n');
    for (let index = 1; index < 23; index += 1) symlinkSync('a.txt', join(dir, 'repo', `link-${String(index).padStart(2, '0')}`));
    const many = await shell(w, { cwd: dir })(['start'], { file: ['repo'] }, ['make']);
    expect(many.err.split('\n')).toHaveLength(1 + 20 + 1 + 1);
    expect(many.err).toMatch(/\nand 3 more: 23 in all\n$/);
  });

  it('with --json gives what the MCP tool answers, skipped paths included, and nothing beside it', async () => {
    const dir = folder();
    mkdirSync(join(dir, 'repo'));
    symlinkSync('nowhere', join(dir, 'repo', 'link'));
    const { out, err } = await shell(world(), { cwd: dir })(['start'], { json: true, file: ['repo'] }, ['make']);
    expect(JSON.parse(out)).toEqual({
      job_id: expect.stringMatching(/^[0-9a-f]{32}$/),
      sent: [{ to: 'repo', files: 0, bytes: 0 }],
      skipped: { count: 1, first: ['repo/link'] },
    });
    expect(err).toBe('');
  });

  it('reads status, logs, result and files, sends more, and closes', async () => {
    const dir = folder();
    const w = world();
    w.worker(workerA);
    const { job_id } = await w.bridge.start({ run: SUMMARISE });
    const run = shell(w, { cwd: dir, stdin: 'Add a title.' });
    await w.clock.advanceAsync(25_000);
    expect((await run(['status', job_id])).out).toMatch(/^running: Running on worker /);
    expect((await run(['logs', job_id])).out).toBe('reading notes\n');
    await w.clock.advanceAsync(60_000);
    expect((await run(['result', job_id])).out).toMatch(/Summary written\.\n[\s\S]*summary\.md {2}12 bytes/);
    expect((await run(['get', job_id, 'summary.md'])).out).toBe('the summary\n');
    expect((await run(['get', job_id, 'blob.bin'], { to: 'got/blob.bin' })).out).toBe(`${join(dir, 'got/blob.bin')}\n`);
    expect([...readFileSync(join(dir, 'got/blob.bin'))]).toEqual([0xff, 0xfe, 0x00]);
    expect((await run(['send', job_id], { instructions: '-' })).out).toBe(`${job_id}\n`);
    expect((await run(['workers'])).out).toMatch(/is online with[\s\S]*has never reached the node/);
    expect((await run(['stop', job_id], { reason: 'enough' })).out).toMatch(/^cancelled/);
    expect((await run(['close', job_id])).out).toMatch(/^closed/);
  });

  it('get --to keeps a file that is there unless --force, and writes where the owner says but never over the key, in the bridge\'s folder or through a link', async () => {
    const dir = folder();
    const other = folder();
    const w = world();
    w.worker(workerA);
    const { job_id } = await w.bridge.start({ run: SUMMARISE });
    await w.clock.advanceAsync(120_000);
    const run = shell(w, { cwd: dir });
    writeFileSync(join(dir, 'mine.md'), 'mine');
    const kept = await run(['get', job_id, 'summary.md'], { to: 'mine.md' });
    expect(kept.code).toBe(EXIT.error);
    expect(kept.err).toMatch(/state_conflict.*--force/);
    expect(readFileSync(join(dir, 'mine.md'), 'utf8')).toBe('mine');
    expect((await run(['get', job_id, 'summary.md'], { to: 'mine.md', force: true })).code).toBe(EXIT.ok);
    expect(readFileSync(join(dir, 'mine.md'), 'utf8')).toBe('the summary\n');

    const away = await run(['get', job_id, 'summary.md'], { to: join(other, 'summary.md') });
    expect(away).toMatchObject({ code: EXIT.ok, err: '' });
    expect(readFileSync(join(other, 'summary.md'), 'utf8')).toBe('the summary\n');

    const guarded = shell(w, { cwd: dir, own: [join(other, '.nectary'), join(other, 'queen.key')] });
    mkdirSync(join(other, '.nectary'));
    writeFileSync(join(other, 'queen.key'), 'the key');
    symlinkSync(join(other, 'elsewhere'), join(other, 'link'));
    for (const to of ['.nectary/bridge.json', 'queen.key', 'link']) {
      expect((await guarded(['get', job_id, 'summary.md'], { to: join(other, to), force: true })).err, to).toMatch(/^forbidden/);
    }
    expect(readdirSync(other).sort()).toEqual(['.nectary', 'link', 'queen.key', 'summary.md']);
    expect(readFileSync(join(other, 'queen.key'), 'utf8')).toBe('the key');
  });

  it('start --file with a name that has = in it: a = at the end says the name is whole', async () => {
    const dir = folder();
    writeFileSync(join(dir, 'a=b'), 'x');
    const w = world();
    const run = shell(w, { cwd: dir });
    const started = await run(['start'], { file: ['a=b='], json: true }, ['true']);
    expect(JSON.parse(started.out)).toMatchObject({ sent: [{ to: 'a=b', files: 1, bytes: 1 }] });
    expect((await run(['start'], { file: ['a=b'] }, ['true'])).err).toMatch(/cannot read .*\/a: ENOENT/);
  });

  it('answers a wrong call or an unknown job with exit code 2 and why, as JSON too when asked', async () => {
    const w = world();
    const run = shell(w);
    expect(await run([])).toMatchObject({ code: 2, err: expect.stringContaining('a command is required') });
    expect(await run(['fly'])).toMatchObject({ code: 2, err: expect.stringContaining('no command fly') });
    expect(await run(['wait'])).toMatchObject({ code: 2, err: expect.stringContaining('<job>') });
    expect(await run(['start'])).toMatchObject({ code: 2, err: expect.stringContaining('either --agent') });
    expect(await run(['wait', 'f'.repeat(32)], { 'max-s': 'soon' })).toMatchObject({ code: 2 });
    const missing = await run(['status', 'f'.repeat(32)], { json: true });
    expect(missing.code).toBe(2);
    expect(JSON.parse(missing.out).error.code).toBe('not_found');
  });
});

describe('the output lines of a job', () => {
  it('joins tails that overlap, holds a line until it is whole, and says when output was missed', () => {
    const lines = new OutputLines();
    expect(lines.next('one\ntw')).toEqual(['one']);
    expect(lines.next('one\ntwo\nthree\n')).toEqual(['two', 'three']);
    expect(lines.next('three\nfour')).toEqual([]);
    expect(lines.next('three\nfour')).toEqual([]);
    expect(lines.next('nothing in common\n')).toEqual(['four', '(some output was not shown)', 'nothing in common']);
    expect(lines.rest()).toEqual([]);
  });

  it('lets no control sequence of the worker reach the terminal', () => {
    expect(new OutputLines().next('\x1b[2J\x1b[31mred\x1b[0m\x07\r\n')).toEqual(['red']);
  });
});
