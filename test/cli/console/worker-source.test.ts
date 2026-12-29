// The worker as its screen finds it on a machine: real processes, its socket, its page and its files.

import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { workerSource } from '../../../src/cli/console/worker-top.ts';
import { systemClock } from '../../../src/runtime/index.ts';
import { cleanUp, codeIn, env, folder, json, nectary, up } from '../homes.ts';

afterEach(cleanUp);

const TOP = join(import.meta.dirname, '..', '..', '..', 'src', 'cli', 'console', 'worker-top.ts');

/** The command as whoever wires it in calls it. */
function top(home: string, ...args: string[]) {
  const script = `const { workerTop } = await import(${JSON.stringify(TOP)}); await workerTop(${JSON.stringify(args)}, ${JSON.stringify(home)}, 'nectary');`;
  const { status, stdout, stderr } = spawnSync(process.execPath, ['--input-type=module', '-e', script], { cwd: home, env: env(home), encoding: 'utf8', timeout: 20_000, input: '' });
  return { code: status, out: stdout, err: stderr };
}

/** A node, a queen and a worker that nobody started by hand; `page`: where that of the worker is. */
async function working(page: string) {
  const queen = folder();
  const node = await up(queen, ['node', '--listen', '127.0.0.1:0', '--admitted-every-ms', '50', '--plain'], /listening on/);
  writeFileSync(join(queen, 'node', 'node.json'), JSON.stringify({ listen: new URL(node.line.slice(node.line.indexOf('http'))).host }));
  nectary(queen, ['init']);
  await expect.poll(() => nectary(queen, ['invite', 'worker']).err, { timeout: 10_000 }).toContain('a secret');
  const home = folder();
  env(home);
  writeFileSync(join(home, 'worker', 'worker.json'), JSON.stringify({ page }));
  const joined = nectary(home, ['join', codeIn(nectary(queen, ['invite', 'worker', 'linux']).out), '--host']);
  expect(joined.code, joined.err).toBe(0);
  await expect.poll(() => nectary(queen, ['jobs', 'workers']).out, { timeout: 10_000 }).toContain('is online');
  return { home, run: (...args: string[]) => nectary(queen, args) };
}

describe('the worker of a machine, for its screen', { timeout: 60_000 }, () => {
  it.each([['127.0.0.1:0', 'by its page'], ['off', 'by its files, with its page off']])('is found (%s: %s), and a yes sent twice is one', async (page) => {
    const { home, run } = await working(page);
    const id = run('jobs', 'start', '--needs', '{"egress":["repo.example"]}', '--', 'echo', 'out').out.trim();
    const source = workerSource(home, systemClock);
    await expect.poll(async () => (await source.look())?.state.asks.length, { timeout: 15_000, interval: 200 }).toBe(1);
    const found = (await source.look())!;
    expect(found.partly === undefined).toBe(page !== 'off');
    expect(found.state).toMatchObject({ ready: true, contact: { answers: true }, asks: [{ job_id: id, hosts: ['repo.example'] }], works_for: [{ sandboxes: ['host'] }] });

    const said = top(home, '--plain');
    expect(said, said.err).toMatchObject({ code: 0, err: '' });
    expect(said.out).toContain('jobs that wait for a yes: 1');
    expect(said.out).toContain('on this machine itself, as you');
    if (page === 'off') expect(said.out).toContain('is not known here: its page is off');
    // A pipe is no terminal.
    expect(top(home).out).toContain('asks to reach repo.example');
    expect(JSON.parse(top(home, '--json').out)).toMatchObject({ runs: true, worker: { asks: [{ job_id: id }] } });

    const { mark } = found.state.asks[0]!;
    await expect(source.allow({ job_id: id, mark: '0'.repeat(64), how: 'once' })).rejects.toMatchObject({ code: 'state_conflict' });
    await source.allow({ job_id: id, mark, how: 'once' });
    const policy = join(home, 'worker', 'policy.json');
    const after = readFileSync(policy, 'utf8');
    await source.allow({ job_id: id, mark, how: 'once' });
    expect(readFileSync(policy, 'utf8')).toBe(after);
    expect(Object.keys(json(policy).grants)).toEqual([id]);
    // With its page off the worker takes a changed policy up when it next asks for work, as after nectary allow.
    if (page !== 'off') expect(run('jobs', 'wait', id, '--max-s', '20').code).toBe(0);
  });

  it('where none runs, says so and how to start one, of one that was lent and of one that never was', async () => {
    const home = folder();
    expect(top(home)).toMatchObject({ code: 0, out: expect.stringMatching(/^no worker runs on this machine, and it works for nobody yet: nectary invite worker/) });
    writeFileSync(join(home, 'worker', 'worker.json'), JSON.stringify({ node: 'http://127.0.0.1:9' }));
    writeFileSync(join(home, 'worker', 'policy.json'), '{}');
    expect(top(home, '--plain')).toMatchObject({ code: 0, out: 'no worker runs on this machine: nectary worker start starts it\n' });
    expect(JSON.parse(top(home, '--json').out)).toMatchObject({ runs: false, worker: null });
    expect(top(home, '--now')).toMatchObject({ code: 2, err: expect.stringContaining('--now') });
  });
});
