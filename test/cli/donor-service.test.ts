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
const status = (home: string, program?: string) => JSON.parse(nectary(home, ['donor', 'status', '--json'], program === undefined ? {} : { program }).out) as Status;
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
  await expect.poll(() => nectary(home, ['invite', 'donor'], with_).err, { timeout: 10_000 }).toContain('a secret');
  const worker = folder();
  const joined = nectary(worker, ['join', codeIn(nectary(home, ['invite', 'donor', 'linux'], with_).out), '--host'], with_);
  await expect.poll(() => nectary(home, ['jobs', 'workers'], with_).out, { timeout: 10_000 }).toContain('is online');
  return { home, worker, joined, run: (...args: string[]) => nectary(home, args, with_), donor: (...args: string[]) => nectary(worker, ['donor', ...args], with_) };
}

describe('a machine that lends itself with no terminal open', { timeout: 60_000 }, () => {
  it('starts with the line that joins it, does the jobs, shows them on its page, and ends when it is told', async () => {
    const { worker, joined, run, donor } = await working();
    expect(joined.code, joined.err).toBe(0);
    expect(joined.out).toContain('this machine lends itself from now on');
    const now = status(worker);
    expect(now).toMatchObject({ runs: true, alone: true, ready: true, running: 0 });
    // Whoever can open its socket can end it, and read what the jobs print.
    expect([statSync(join(worker, 'donor')).mode & 0o777, statSync(join(worker, 'donor', 'socket')).mode & 0o777]).toEqual([0o700, 0o600]);

    const id = run('jobs', 'start', '--', 'sh', '-c', 'echo hello; until [ -e go ]; do sleep 0.05; done').out.trim();
    await expect.poll(() => status(worker).running, { timeout: 15_000 }).toBe(1);
    const opened = donor('page');
    expect(opened.code, opened.err).toBe(0);
    const page = await openPage(pageHtml('donor-page.html'), opened.out.trim().split('\n').at(-1)!);
    expect(page.at('jobs').textContent).toContain(id.slice(0, 8));
    expect(page.at('works').textContent).toContain('directly on this machine, as you');
    expect(donor('status').out).toMatch(/runs for .*\n {2}jobs {5}1 running/);

    // Asked for again, it is the same one; and nobody else gets its folder, whose jobs it would take for leftovers.
    expect(donor('start').out).toContain(`it runs already, process ${now.pid}`);
    expect(donor('--plain')).toMatchObject({ code: 2, err: expect.stringContaining(`runs already, process ${now.pid}`) });
    expect(nectary(worker, ['join', codeIn(run('invite', 'donor').out)]).out).toContain('the donor that runs here takes it up by itself');
    expect(status(worker).pid).toBe(now.pid);

    run('jobs', 'stop', id);
    expect(donor('stop')).toMatchObject({ code: 0, out: expect.stringContaining('lent to nobody until nectary donor start') });
    expect(gone(now.pid)).toBe(true);
    expect(donor('stop')).toMatchObject({ code: 0, out: 'no donor of this machine runs\n' });
    expect(status(worker)).toEqual({ runs: false });
    expect(existsSync(join(worker, 'donor', 'running.json'))).toBe(false);
  });

  it('killed, it is started again and the job it had goes on to its end', async () => {
    const { worker, run, donor } = await working();
    const { pid, page } = status(worker);
    endService(worker);
    await expect.poll(() => gone(pid)).toBe(true);
    const id = run('jobs', 'start', '--', 'echo', 'hello').out.trim();
    expect(donor('status').out).toContain('it does not run');
    expect(donor('start').code).toBe(0);
    expect(run('jobs', 'wait', id, '--max-s', '20').code).toBe(0);
    expect(status(worker).pid).not.toBe(pid);
    expect(page.url).toMatch(/^http:\/\/127\.0\.0\.1:/);
  });

  it('with newer code on disk it takes no more jobs, ends the one it has, and starts again by itself', async () => {
    const copy = folder();
    cpSync(join(ROOT, 'src'), join(copy, 'src'), { recursive: true });
    writeFileSync(join(copy, 'package.json'), '{"type":"module"}');
    symlinkSync(realpathSync(join(ROOT, 'node_modules')), join(copy, 'node_modules'));
    const program = join(copy, 'src', 'cli', 'nectary.ts');
    const { worker, run, donor } = await working(program);
    const go = join(folder(), 'go');
    const first = run('jobs', 'start', '--', 'sh', '-c', `until [ -e ${go} ]; do sleep 0.05; done; echo went`).out.trim();
    await expect.poll(() => status(worker, program).running, { timeout: 15_000 }).toBe(1);
    const before = status(worker, program);
    appendFileSync(join(copy, 'src', 'cli', 'face.css'), '/* newer */\n');
    // Twice: the second says the same.
    for (let n = 0; n < 2; n += 1) expect(donor('start').out).toMatch(/starts again by itself as it is now once the job that runs ends/);
    expect(status(worker, program).pid).toBe(before.pid);
    writeFileSync(go, '');
    expect(run('jobs', 'wait', first, '--max-s', '20').code).toBe(0);
    await expect.poll(() => ((now) => now.runs && now.ready && now.print !== before.print)(status(worker, program)), { timeout: 15_000 }).toBe(true);
    const second = run('jobs', 'start', '--', 'echo', 'again').out.trim();
    expect(run('jobs', 'wait', second, '--max-s', '20').code).toBe(0);
  });

  it('with no screen: a job that asks for more is let from the page that another machine opens, and runs at once', async () => {
    const { worker, run, donor } = await working();
    expect(status(worker).opened).toBeNull();
    const settings = join(worker, 'donor', 'donor.json');
    // Any free port, where there would be the usual one.
    writeFileSync(settings, JSON.stringify({ ...json(settings), 'open-page': '127.0.0.1:0' }));
    const again = nectary(worker, ['join', codeIn(run('invite', 'donor').out), '--open-page']);
    expect(again.out).toMatch(/from another machine: https:\/\/127\.0\.0\.1:\d+\n.*asks for this code, and sets the password: \w{5}-\w{5}/);
    expect(json(settings)['open-page']).toBe('127.0.0.1:0');
    const { opened, pid } = status(worker);
    const html = pageHtml('donor-page.html');
    const browser = new Browser(pastTheWarning);
    const page = await openPage(html, `${opened!.urls[0]}/`, browser);
    page.at('first-code').value = opened!.code!;
    page.at('first-password').value = 'a good long one';
    await page.at('first-form').fire('submit');
    expect(page.at('content').hidden, page.at('notice').textContent).toBe(false);

    const id = run('jobs', 'start', '--needs', '{"egress":["repo.example"]}', '--', 'echo', 'out').out.trim();
    await expect.poll(async () => (await page.refresh(), page.at('asks').textContent), { timeout: 15_000 }).toContain('to reach repo.example');
    expect(run('jobs', 'status', id).out).toContain('nectary donor page');
    expect(donor('status').out).toContain('a job waits for more than this machine gives');
    await page.at(`once ${id}`).fire('click');
    expect(run('jobs', 'wait', id, '--max-s', '20').code).toBe(0);
    expect(json(join(worker, 'donor', 'policy.json')).grants).toHaveProperty(id);
    expect(status(worker).pid).toBe(pid);

    // The password that was set is good after a new start, until it is taken away.
    expect(donor('reset-password').out).toMatch(/sets the next: \w{5}-\w{5}/);
    await page.refresh();
    expect([page.at('content').hidden, page.at('first').hidden]).toEqual([true, false]);
  });

  it('says why it does not start: nobody to work for, or a policy that is not good', () => {
    const home = folder();
    expect(nectary(home, ['donor', 'start'])).toMatchObject({ code: 2, err: expect.stringContaining('lends itself to nobody yet') });
    expect(nectary(home, ['donor', 'page'])).toMatchObject({ code: 2, err: expect.stringContaining('nectary donor start') });
    nectary(home, ['donor', '--node', 'http://127.0.0.1:9']);
    writeFileSync(join(home, 'donor', 'policy.json'), JSON.stringify({ ...json(join(home, 'donor', 'policy.json')), slots: 0 }));
    expect(nectary(home, ['donor', 'start'])).toMatchObject({ code: 2, err: expect.stringMatching(/did not start: it ended with 2[\s\S]*slots[\s\S]*all it said is in/) });
    expect(readFileSync(join(home, 'donor', 'donor.log'), 'utf8')).toContain('slots');
    expect(nectary(home, ['donor', 'start', '--now'])).toMatchObject({ code: 2, err: expect.stringContaining('takes nothing else') });
  });
});
