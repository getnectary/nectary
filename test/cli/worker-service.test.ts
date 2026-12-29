// A machine that lends itself with no terminal open, as real processes.

import { appendFileSync, cpSync, existsSync, readFileSync, realpathSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { pageHtml } from '../../src/cli/pages.ts';
import { cleanUp, codeIn, endService, folder, json, nectary, up } from './homes.ts';
import { Browser, openPage, pastTheWarning } from './page-dom.ts';

afterEach(cleanUp);

const ROOT = join(import.meta.dirname, '..', '..');

interface Status {
  runs: boolean;
  pid: number;
  print: string;
  alone: boolean;
  ready: boolean;
  running: number;
  page: { url: string };
  opened: { urls: string[]; code: string | null } | null;
}
const status = (home: string, program?: string) => JSON.parse(nectary(home, ['worker', 'status', '--json'], program === undefined ? {} : { program }).out) as Status;
const gone = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return false;
  } catch {
    return true;
  }
};

/** A node, a machine that sends work and one that lends itself by its line, which nobody started by hand. */
async function working(program?: string) {
  const with_ = program === undefined ? {} : { program };
  const home = folder();
  const node = await up(home, ['node', '--listen', '127.0.0.1:0', '--admitted-every-ms', '50', '--plain'], /listening on/, program);
  writeFileSync(join(home, 'node', 'node.json'), JSON.stringify({ listen: new URL(node.line.slice(node.line.indexOf('http'))).host }));
  nectary(home, ['init'], with_);
  await expect.poll(() => nectary(home, ['invite', 'worker'], with_).err, { timeout: 10_000 }).toContain('a secret');
  const workerHome = folder();
  const joined = nectary(workerHome, ['join', codeIn(nectary(home, ['invite', 'worker', 'linux'], with_).out), '--host'], with_);
  await expect.poll(() => nectary(home, ['jobs', 'workers'], with_).out, { timeout: 10_000 }).toContain('is online');
  return { home, workerHome, joined, run: (...args: string[]) => nectary(home, args, with_), worker: (...args: string[]) => nectary(workerHome, ['worker', ...args], with_) };
}

describe('a machine that lends itself with no terminal open', { timeout: 60_000 }, () => {
  it('starts with the line that joins it, does the jobs, shows them on its page, and ends when it is told', async () => {
    const { workerHome, joined, run, worker } = await working();
    expect(joined.code, joined.err).toBe(0);
    expect(joined.out).toContain('this machine is a worker from now on');
    const now = status(workerHome);
    expect(now).toMatchObject({ runs: true, alone: true, ready: true, running: 0 });
    // Whoever can open its socket can end it, and read what the jobs print.
    expect([statSync(join(workerHome, 'worker')).mode & 0o777, statSync(join(workerHome, 'worker', 'socket')).mode & 0o777]).toEqual([0o700, 0o600]);

    const id = run('jobs', 'start', '--', 'sh', '-c', 'echo hello; until [ -e go ]; do sleep 0.05; done').out.trim();
    await expect.poll(() => status(workerHome).running, { timeout: 15_000 }).toBe(1);
    const opened = worker('page');
    expect(opened.code, opened.err).toBe(0);
    const page = await openPage(pageHtml('worker-page.html'), opened.out.trim().split('\n').at(-1)!);
    expect(page.at('jobs').textContent).toContain(id.slice(0, 8));
    expect(page.at('works').textContent).toContain('directly on this machine, as you');
    expect(worker('status').out).toMatch(/runs for .*\n {2}jobs {5}1 running/);

    // Asked for again, it is the same one; and nobody else gets its folder, whose jobs it would take for leftovers.
    expect(worker('start').out).toContain(`it runs already, process ${now.pid}`);
    expect(worker('--plain')).toMatchObject({ code: 2, err: expect.stringContaining(`runs already, process ${now.pid}`) });
    expect(nectary(workerHome, ['join', codeIn(run('invite', 'worker').out)]).out).toContain('the worker that runs here takes it up by itself');
    expect(status(workerHome).pid).toBe(now.pid);

    run('jobs', 'stop', id);
    expect(worker('stop')).toMatchObject({ code: 0, out: expect.stringContaining('takes no job until nectary worker start') });
    expect(gone(now.pid)).toBe(true);
    expect(worker('stop')).toMatchObject({ code: 0, out: 'no worker of this machine runs\n' });
    expect(status(workerHome)).toEqual({ runs: false });
    expect(existsSync(join(workerHome, 'worker', 'running.json'))).toBe(false);
  });

  it('killed, it is started again and the job it had goes on to its end', async () => {
    const { workerHome, run, worker } = await working();
    const { pid, page } = status(workerHome);
    endService(workerHome);
    await expect.poll(() => gone(pid)).toBe(true);
    const id = run('jobs', 'start', '--', 'echo', 'hello').out.trim();
    expect(worker('status').out).toContain('it does not run');
    expect(worker('start').code).toBe(0);
    expect(run('jobs', 'wait', id, '--max-s', '20').code).toBe(0);
    expect(status(workerHome).pid).not.toBe(pid);
    expect(page.url).toMatch(/^http:\/\/127\.0\.0\.1:/);
  });

  it('with newer code on disk it takes no more jobs, ends the one it has, and starts again by itself', async () => {
    const copy = folder();
    cpSync(join(ROOT, 'src'), join(copy, 'src'), { recursive: true });
    writeFileSync(join(copy, 'package.json'), '{"type":"module"}');
    symlinkSync(realpathSync(join(ROOT, 'node_modules')), join(copy, 'node_modules'));
    const program = join(copy, 'src', 'cli', 'nectary.ts');
    const { workerHome, run, worker } = await working(program);
    const go = join(folder(), 'go');
    const first = run('jobs', 'start', '--', 'sh', '-c', `until [ -e ${go} ]; do sleep 0.05; done; echo went`).out.trim();
    await expect.poll(() => status(workerHome, program).running, { timeout: 15_000 }).toBe(1);
    const before = status(workerHome, program);
    appendFileSync(join(copy, 'src', 'cli', 'face.css'), '/* newer */\n');
    // Twice: the second says the same.
    for (let n = 0; n < 2; n += 1) expect(worker('start').out).toMatch(/starts again by itself as it is now once the job that runs ends/);
    expect(status(workerHome, program).pid).toBe(before.pid);
    writeFileSync(go, '');
    expect(run('jobs', 'wait', first, '--max-s', '20').code).toBe(0);
    await expect.poll(() => ((now) => now.runs && now.ready && now.print !== before.print)(status(workerHome, program)), { timeout: 15_000 }).toBe(true);
    const second = run('jobs', 'start', '--', 'echo', 'again').out.trim();
    expect(run('jobs', 'wait', second, '--max-s', '20').code).toBe(0);
  });

  it('with no screen: a job that asks for more is let from the page that another machine opens, and runs at once', async () => {
    const { workerHome, run, worker } = await working();
    expect(status(workerHome).opened).toBeNull();
    const settings = join(workerHome, 'worker', 'worker.json');
    // Any free port, where there would be the usual one.
    writeFileSync(settings, JSON.stringify({ ...json(settings), 'open-page': '127.0.0.1:0' }));
    const again = nectary(workerHome, ['join', codeIn(run('invite', 'worker').out), '--open-page']);
    expect(again.out).toMatch(/from another machine: https:\/\/127\.0\.0\.1:\d+\n.*asks for this code, and sets the password: \w{5}-\w{5}/);
    expect(json(settings)['open-page']).toBe('127.0.0.1:0');
    const { opened, pid } = status(workerHome);
    const html = pageHtml('worker-page.html');
    const browser = new Browser(pastTheWarning);
    const page = await openPage(html, `${opened!.urls[0]}/`, browser);
    page.at('first-code').value = opened!.code!;
    page.at('first-password').value = 'a good long one';
    await page.at('first-form').fire('submit');
    expect(page.at('content').hidden, page.at('notice').textContent).toBe(false);

    const id = run('jobs', 'start', '--needs', '{"egress":["repo.example"]}', '--', 'echo', 'out').out.trim();
    await expect.poll(async () => (await page.refresh(), page.at('asks').textContent), { timeout: 15_000 }).toContain('to reach repo.example');
    expect(run('jobs', 'status', id).out).toContain('nectary worker page');
    expect(worker('status').out).toContain('a job waits for more than this machine gives');
    await page.at(`once ${id}`).fire('click');
    expect(run('jobs', 'wait', id, '--max-s', '20').code).toBe(0);
    expect(json(join(workerHome, 'worker', 'policy.json')).grants).toHaveProperty(id);
    expect(status(workerHome).pid).toBe(pid);

    // The password that was set is good after a new start, until it is taken away.
    expect(worker('reset-password').out).toMatch(/sets the next: \w{5}-\w{5}/);
    await page.refresh();
    expect([page.at('content').hidden, page.at('first').hidden]).toEqual([true, false]);
  });

  it('says why it does not start: nobody to work for, or a policy that is not good', () => {
    const home = folder();
    expect(nectary(home, ['worker', 'start'])).toMatchObject({ code: 2, err: expect.stringContaining('works for nobody yet') });
    expect(nectary(home, ['worker', 'page'])).toMatchObject({ code: 2, err: expect.stringContaining('nectary worker start') });
    nectary(home, ['worker', '--node', 'http://127.0.0.1:9']);
    writeFileSync(join(home, 'worker', 'policy.json'), JSON.stringify({ ...json(join(home, 'worker', 'policy.json')), slots: 0 }));
    expect(nectary(home, ['worker', 'start'])).toMatchObject({ code: 2, err: expect.stringMatching(/did not start: it ended with 2[\s\S]*slots[\s\S]*all it said is in/) });
    expect(readFileSync(join(home, 'worker', 'worker.log'), 'utf8')).toContain('slots');
    expect(nectary(home, ['worker', 'start', '--now'])).toMatchObject({ code: 2, err: expect.stringContaining('takes nothing else') });
  });
});
