// The service that the commands of a machine start for themselves, as real processes.

import { spawn } from 'node:child_process';
import { appendFileSync, cpSync, existsSync, readFileSync, realpathSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { cleanUp, codeIn, endService, env, folder, json, nectary, up } from './homes.ts';

afterEach(cleanUp);

const ROOT = join(import.meta.dirname, '..', '..');

interface Status {
  runs: boolean;
  pid: number;
  print: string;
  page: { url: string };
  queens: Array<{ dir: string }>;
}
const status = (home: string, program?: string) => JSON.parse(nectary(home, ['queen', 'status', '--json'], program === undefined ? {} : { program }).out) as Status;

/** A node, a queen in `home` and a worker that runs jobs on this machine, all of one home. */
async function working(home = folder(), program?: string) {
  const with_ = program === undefined ? {} : { program };
  const node = await up(home, ['node', '--listen', '127.0.0.1:0', '--admitted-every-ms', '50', '--plain'], /listening on/, program);
  writeFileSync(join(home, 'node', 'node.json'), JSON.stringify({ listen: new URL(node.line.slice(node.line.indexOf('http'))).host }));
  nectary(home, ['init'], with_);
  await expect.poll(() => nectary(home, ['invite', 'worker'], with_).err, { timeout: 10_000 }).toContain('a secret');
  const worker = folder();
  expect(nectary(worker, ['join', codeIn(nectary(home, ['invite', 'worker'], with_).out), '--host', '--no-start'], with_).code).toBe(0);
  await up(worker, ['worker', '--claim-every-ms', '100', '--beat-every-ms', '200', '--plain'], /connected to the node/, program);
  await expect.poll(() => nectary(home, ['jobs', 'workers'], with_).out, { timeout: 10_000 }).toContain('is online');
  return { home, run: (...args: string[]) => nectary(home, args, with_) };
}

describe('the service of a machine that sends work', { timeout: 30_000 }, () => {
  it('starts with the first command that needs it, is one for all of them, and shows on its page what they sent', async () => {
    const { home, run } = await working();
    const { pid, page, queens } = status(home);
    expect(queens.map(({ dir }) => dir)).toEqual([join(home, 'queen-key')]);
    // Whoever can open its socket can send work as this queen.
    expect(statSync(join(home, 'queen-key')).mode & 0o777).toBe(0o700);
    expect(statSync(join(home, 'queen', 'socket')).mode & 0o777).toBe(0o600);

    writeFileSync(join(home, 'input.txt'), 'from here\n');
    const started = run('jobs', 'start', '--file', 'input.txt', '--', 'sh', '-c', 'cat input.txt && cp input.txt out/back.txt');
    expect(started.code, started.err).toBe(0);
    const id = started.out.trim();
    expect(run('jobs', 'wait', id, '--max-s', '15').code).toBe(0);
    expect(run('jobs', 'result', id).out).toContain('from here');
    expect(run('jobs', 'get', id, 'back.txt', '--to', 'back.txt').code).toBe(0);
    expect(readFileSync(join(home, 'back.txt'), 'utf8')).toBe('from here\n');
    expect(run('jobs', 'get', id, 'back.txt').out).toBe('from here\n');

    // The page, as a browser that was given the address: let in once, and with the bare address from then on.
    const opened = run('queen');
    const address = opened.out.trim().split('\n').at(-1)!;
    expect(address.startsWith(`${page.url}/#`)).toBe(true);
    const enter = () => fetch(`${page.url}/enter`, { method: 'POST', body: JSON.stringify({ ticket: new URL(address).hash.slice(1) }) });
    const { token } = (await (await enter()).json()) as { token: string };
    expect((await enter()).status).toBe(401);
    const state = await fetch(`${page.url}/state`, { headers: { authorization: `Bearer ${token}` } });
    expect(await state.json()).toMatchObject({ queens: [{ jobs: [{ job_id: id, state: 'done' }], workers: [{ online: true }] }] });
    expect(run('jobs', 'page').out).toContain(page.url);

    expect(status(home).pid).toBe(pid);
    expect(run('queen', 'status').out).toMatch(new RegExp(`^runs for .*, process ${pid}\n  page     ${page.url}\n  queen    ${home}`));
    // Ended, and ended again; what it was doing goes on with the next one, at the same address for the same browser.
    writeFileSync(join(home, 'queen', 'queen.json'), JSON.stringify({ page: new URL(page.url).host }));
    expect(run('queen', 'stop').out).toContain(`stopped, process ${pid}`);
    expect(run('queen', 'stop').out).toBe('it did not run\n');
    expect(run('jobs', 'result', id).out).toContain('from here');
    expect(status(home).pid).not.toBe(pid);
    // A connection of its own: the one kept from before was to the service that ended.
    expect((await fetch(`${page.url}/state`, { headers: { authorization: `Bearer ${token}`, connection: 'close' } }).catch(() => fetch(`${page.url}/state`, { headers: { authorization: `Bearer ${token}` } }))).status).toBe(200);
  }, 60_000);

  it('gives its place to one of the code that is on disk now, and a wait that was going on ends well', async () => {
    const copy = folder();
    cpSync(join(ROOT, 'src'), join(copy, 'src'), { recursive: true });
    writeFileSync(join(copy, 'package.json'), '{"type":"module"}');
    symlinkSync(realpathSync(join(ROOT, 'node_modules')), join(copy, 'node_modules'));
    const program = join(copy, 'src', 'cli', 'nectary.ts');
    const { home, run } = await working(folder(), program);
    const before = status(home, program);
    const id = run('jobs', 'start', '--', 'sh', '-c', 'until [ -e go ]; do sleep 0.05; done; echo went').out.trim();
    const waiting = up(home, ['jobs', 'wait', id, '--max-s', '30'], /\[\+/, program);
    const { child, said } = await waiting;

    appendFileSync(join(copy, 'src', 'cli', 'face.css'), '/* newer */\n');
    expect(run('jobs', 'status', id).code).toBe(0);
    const after = status(home, program);
    expect(after.pid).not.toBe(before.pid);
    expect(after.print).not.toBe(before.print);
    run('jobs', 'stop', id);
    await new Promise((resolve) => child.once('exit', resolve));
    expect(said()).toContain('cancelled');
    expect(said()).not.toContain('does not answer');
    await expect.poll(() => gone(before.pid), { timeout: 10_000 }).toBe(true);
  }, 60_000);

  it('is seen from a terminal with nectary top, and in a pipe as bare text that ends', async () => {
    const { home, run } = await working();
    const id = run('jobs', 'start', '--', 'echo', 'hello').out.trim();
    expect(run('jobs', 'wait', id, '--max-s', '15').code).toBe(0);
    const said = run('top');
    expect(said.code, said.err).toBe(0);
    expect(said.out).toMatch(/^queen this machine\nnode http:\/\/127\.0\.0\.1:\d+: answers\nworkers: 1\n/);
    expect(said.out).toMatch(new RegExp(`jobs that wait or run: 0\njobs that ended lately: 1\n  ${id.slice(0, 8)}  done .* echo hello\n`));
    expect(said.out).not.toContain('\x1b');
    expect(JSON.parse(run('top', '--json').out)).toMatchObject({ queens: [{ dir: join(home, 'queen-key'), answers: true, ended: [{ id, state: 'done', what: 'echo hello' }] }] });
    expect(run('top', '--loud')).toMatchObject({ code: 2, err: expect.stringContaining('--loud') });
  }, 60_000);

  it('killed in the middle, the next command starts another and nothing is lost', async () => {
    const { home, run } = await working();
    const id = run('jobs', 'start', '--', 'echo', 'hello').out.trim();
    const { pid } = status(home);
    endService(home);
    await expect.poll(() => gone(pid)).toBe(true);
    expect(run('jobs', 'wait', id, '--max-s', '15').code).toBe(0);
    expect(status(home).pid).not.toBe(pid);
  }, 60_000);

  it('several commands at once share one, whichever of them started it', async () => {
    const home = folder();
    nectary(home, ['init', '--node', 'http://127.0.0.1:9']);
    const { program } = { program: join(ROOT, 'src', 'cli', 'nectary.ts') };
    const codes = await Promise.all(
      Array.from({ length: 5 }, () => new Promise((resolve) => spawn(process.execPath, [program, 'jobs', 'aside'], { cwd: home, env: env(home), stdio: 'ignore' }).once('exit', resolve))),
    );
    expect(codes).toEqual([0, 0, 0, 0, 0]);
    const { pid } = status(home);
    // Those that came late have seen that they are not the one.
    await expect.poll(() => others(home, pid), { timeout: 15_000 }).toEqual([]);
    expect(status(home).pid).toBe(pid);
  }, 60_000);

  it('a page whose port is taken is said, and does not keep the work from going on', async () => {
    const home = folder();
    nectary(home, ['init', '--node', 'http://127.0.0.1:9']);
    const other = createServer().listen(0, '127.0.0.1');
    await new Promise((resolve) => other.once('listening', resolve));
    const { port } = other.address() as AddressInfo;
    writeFileSync(join(home, 'queen', 'queen.json'), JSON.stringify({ page: `127.0.0.1:${port}` }));
    try {
      expect(nectary(home, ['jobs', 'aside']).code).toBe(0);
      expect(nectary(home, ['queen'])).toMatchObject({ code: 2, err: expect.stringContaining(`127.0.0.1:${port}: another program is there`) });
    } finally {
      await new Promise((resolve) => other.close(resolve));
    }
    await expect.poll(() => nectary(home, ['queen']).out, { timeout: 15_000 }).toContain(`http://127.0.0.1:${port}/#`);
  }, 60_000);

  it('without it, each command does all of it by itself, and says why when it is not by choice', () => {
    const home = folder();
    nectary(home, ['init', '--node', 'http://127.0.0.1:9']);
    const off = nectary(home, ['jobs', 'aside'], { more: { NECTARY_QUEEN: 'off' } });
    expect(off).toMatchObject({ code: 0, err: '' });
    const held = nectary(home, ['jobs', 'aside'], { more: { SANDBOX_RUNTIME: '1' } });
    expect(held).toMatchObject({ code: 0, err: expect.stringContaining('works by itself this time') });
    expect(existsSync(join(home, 'queen', 'running.json'))).toBe(false);
    expect(nectary(home, ['queen', 'dance'])).toMatchObject({ code: 2, err: expect.stringContaining('nectary queen status') });
    expect(nectary(home, ['queen', 'status']).out).toContain('does not run');
  });

  it('a home with a long name has its socket elsewhere, still its user\'s alone', () => {
    const home = join(folder(), 'n'.repeat(120));
    nectary(folder(), ['queen', 'status']);
    const made = nectary(home, ['init', '--node', 'http://127.0.0.1:9']);
    expect(made.code, made.err).toBe(0);
    try {
      expect(nectary(home, ['jobs', 'aside'])).toMatchObject({ code: 0, err: '' });
      expect(status(home).runs).toBe(true);
      expect(json(join(home, 'queen', 'running.json')).pid).toBe(status(home).pid);
    } finally {
      nectary(home, ['queen', 'stop']);
    }
  }, 30_000);
});

function gone(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch {
    return true;
  }
}

/** Processes that ran as the service of `home` and still do, but `pid`: as its log says. */
function others(home: string, pid: number): number[] {
  const log = readFileSync(join(home, 'queen', 'queen.log'), 'utf8');
  return [...log.matchAll(/runs as process (\d+)/g)].map((found) => Number(found[1])).filter((one) => one !== pid && !gone(one));
}
