// `nectary try`: all of Nectary in one place, as real processes, from nothing to nothing.

import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { pageHtml } from '../../src/cli/pages.ts';
import { cleanUp, endService, env, folder, json, nectary } from './homes.ts';
import { openPage } from './page-dom.ts';

const NECTARY = join(import.meta.dirname, '..', '..', 'src', 'cli', 'nectary.ts');
let trying: ChildProcess | null = null;
let left: string | null = null;

afterEach(() => {
  trying?.kill('SIGKILL');
  if (left !== null && existsSync(left)) endService(left);
  cleanUp();
});

describe('nectary try', { timeout: 60_000 }, () => {
  it('ends with a job done that its pages show, takes another, and leaves nothing when it is over', async () => {
    const child = (trying = spawn(process.execPath, [NECTARY, 'try'], { env: env(folder()), stdio: ['ignore', 'pipe', 'pipe'] }));
    let said = '';
    for (const from of [child.stdout, child.stderr]) from!.on('data', (data: Buffer) => (said += data.toString()));
    await expect.poll(() => said, { timeout: 40_000 }).toContain('Ctrl-C ends it');
    const home = (left = /NECTARY_HOME=(\S+)/.exec(said)![1]!);
    const [ofJobs, ofWorker, ofNode] = [...said.matchAll(/http:\/\/127\.0\.0\.1:\d+\/#\S+/g)].map(([address]) => address) as [string, string, string];

    // The address is good more than once: whoever tries it opens it in another browser, or later.
    for (let n = 0; n < 2; n += 1) {
      const jobs = await openPage(pageHtml('queen-page.html'), ofJobs);
      expect(jobs.at('summary').textContent).toContain('done');
      expect(jobs.at('message').textContent).toContain('Hello from');
      expect(jobs.at('files').textContent).toContain('when.txt');
    }
    const worker = await openPage(pageHtml('worker-page.html'), ofWorker);
    expect(worker.at('works').textContent).toContain('you');
    expect((await openPage(pageHtml('node-page.html'), ofNode)).at('workers').textContent).toContain('helper');

    // From the head of one page to the others, each with a way in for a browser that was never there.
    const from = await openPage(pageHtml('queen-page.html'), ofJobs);
    expect(from.at('places').hidden).toBe(false);
    expect(from.at('places').all().slice(1).map((one) => one.textContent)).toEqual(['Queen', 'Node', 'Worker']);
    for (const [to, html, id, says] of [[ofNode, 'node-page.html', 'workers', 'helper'], [ofWorker, 'worker-page.html', 'works', 'you']] as const) {
      const link = from.at(`to ${new URL(to).origin}`);
      await link.fire('click');
      expect(from.gone()).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/#\S+$/);
      const there = await openPage(pageHtml(html), from.gone()!);
      expect(there.at(id).textContent).toContain(says);
      // All lead to the node, and it leads to none.
      if (html === 'node-page.html') expect(there.at('places')).toBeUndefined();
      else expect(there.at('places').all().slice(1).map((one) => one.textContent)).toEqual(['Queen', 'Node', 'Worker']);
    }

    // Whatever this machine has, a look leaves no image in its Docker.
    const policy = json(join(home, 'worker', 'policy.json')) as { general_image: boolean; queens: Record<string, { sandboxes: string[] }> };
    expect(policy.general_image).toBe(false);
    expect(Object.values(policy.queens).map((queen) => queen.sandboxes)).toEqual([['host']]);

    // The one that asks first, as it says there.
    const id = nectary(home, ['jobs', 'start', '--needs', '{"egress":["example.org"]}', '--', 'echo', 'let']).out.trim();
    await expect.poll(async () => (await worker.refresh(), worker.at('asks').textContent), { timeout: 15_000 }).toContain('to reach example.org');
    await worker.at(`once ${id}`).fire('click');
    expect(nectary(home, ['jobs', 'wait', id, '--max-s', '20']).code).toBe(0);

    const pids = ['queen', 'worker'].map((name) => (json(join(home, name, 'running.json')) as { pid: number }).pid);
    // The node is its child, and notes its process nowhere.
    const processes = spawnSync('ps', ['-A', '-o', 'pid=,ppid=,command='], { encoding: 'utf8' }).stdout.split('\n').map((line) => line.trim().split(/\s+/));
    const node = processes.find(([, parent, ...command]) => Number(parent) === child.pid && command.includes('node') && command.some((word) => word.startsWith('--listen=')));
    pids.push(Number(node?.[0]));
    expect(pids.every((pid) => pid > 0)).toBe(true);
    const over = new Promise((resolve) => child.once('exit', resolve));
    // Slow to end, as on a machine with much to do: it is waited for all the same, and made to in the end.
    process.kill(pids.at(-1)!, 'SIGSTOP');
    child.kill('SIGINT');
    expect(await over).toBe(0);
    expect(existsSync(home)).toBe(false);
    for (const pid of pids) expect(() => process.kill(pid, 0)).toThrow();
  });
});
