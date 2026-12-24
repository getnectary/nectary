import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { MemoryJournal } from '../../src/bridge/index.ts';
import { jobsPage, MAX_JOBS_LISTED, type JobDetail, type JobsState } from '../../src/cli/jobs-page.ts';
import type { LocalPage } from '../../src/node/index.ts';
import { donorA, SUMMARISE, world } from '../bridge/world.ts';
import { openPage } from './page-dom.ts';

const TOKEN = 'j'.repeat(43);
const HTML = readFileSync(join(import.meta.dirname, '..', '..', 'src', 'cli', 'jobs-page.html'), 'utf8');
const open: LocalPage[] = [];

afterEach(async () => {
  await Promise.all(open.splice(0).map((page) => page.close()));
});

async function paged(options: Parameters<typeof world>[0] = {}) {
  const w = world(options);
  const page = jobsPage(w.bridge, TOKEN);
  open.push(page);
  const at = await page.listen();
  const ask = (path: string, body?: unknown, token = TOKEN) =>
    fetch(`${at}/${path}`, { method: body === undefined ? 'GET' : 'POST', headers: { authorization: `Bearer ${token}` }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const json = async <T>(path: string, body?: unknown): Promise<T> => (await ask(path, body)).json() as Promise<T>;
  return { ...w, at, ask, json, state: () => json<JobsState>('state'), detail: (id: string) => json<JobDetail>(`job?id=${id}`) };
}

describe('the page of a queen\'s jobs', () => {
  it('answers nothing but the empty page without its token', async () => {
    const w = await paged();
    expect((await fetch(`${w.at}/`)).status).toBe(200);
    for (const path of ['state', 'job?id=x', 'file?id=x&name=y']) expect((await w.ask(path, undefined, 'wrong')).status).toBe(401);
    expect((await w.ask('job', { action: 'stop', id: 'x' }, 'wrong')).status).toBe(401);
  });

  it('lists the jobs the project started, the newest first, each with what it was started with and how it is', async () => {
    const w = await paged();
    const first = await w.bridge.start({ run: { kind: 'command', argv: ['make', 'test'] } });
    await w.clock.advanceAsync(1_000);
    const second = await w.bridge.start({ run: SUMMARISE });
    const { jobs, more } = await w.state();
    expect(more).toBe(0);
    expect(jobs.map((job) => job.job_id)).toEqual([second.job_id, first.job_id]);
    expect(jobs[0]).toMatchObject({ kind: 'agent', what: 'Summarise notes.md into out/summary.md', state: 'queued' });
    expect(jobs[1]).toMatchObject({ kind: 'command', what: 'make test', state: 'queued', summary: expect.stringMatching(/^Queued for 1s/) });
  });

  it('lists only the newest, and counts the rest', async () => {
    const w = await paged();
    for (let n = 0; n < MAX_JOBS_LISTED + 2; n += 1) {
      await w.bridge.start({ run: { kind: 'command', argv: ['echo', String(n)] } });
      await w.clock.advanceAsync(1);
    }
    const { jobs, more } = await w.state();
    expect(jobs).toHaveLength(MAX_JOBS_LISTED);
    expect(more).toBe(2);
    expect(jobs[0]!.what).toBe(`echo ${MAX_JOBS_LISTED + 1}`);
  });

  it('shows the same jobs from a bridge started again over the journal', async () => {
    const journal = new MemoryJournal();
    const w = await paged({ journal });
    const { job_id } = await w.bridge.start({ run: SUMMARISE });
    expect(w.bridgeOver(journal).known().map((job) => job.job_id)).toEqual([job_id]);
  });

  it('says what a running job last printed, and for a done one its message, where the time went and its files', async () => {
    const w = await paged();
    w.donor(donorA);
    const { job_id } = await w.bridge.start({ run: SUMMARISE });
    await w.clock.advanceAsync(45_000);
    const running = await w.detail(job_id);
    expect(running).toMatchObject({ settled: false, result: null, view: { state: 'running' }, sent: { run: SUMMARISE, attempts: 3 } });
    expect(running.tail).toContain('reading notes');
    expect(running.row.donor).toMatch(/^donor /);

    await w.during(w.bridge.wait(job_id, 120_000), 120_000);
    const done = await w.detail(job_id);
    expect(done).toMatchObject({ settled: true, view: { state: 'done' }, result: { status: 'done', message: 'Summary written.' } });
    expect(done.view.timeline.map((entry) => entry.to)).toEqual(['leased', 'running', 'done']);
    expect(done.result!.files.map((file) => file.name).sort()).toEqual(['big.txt', 'blob.bin', 'summary.md']);
  });

  it('hands over a file of the result as bytes to save, never as something a browser would show', async () => {
    const w = await paged();
    w.donor(donorA);
    const { job_id } = await w.bridge.start({ run: SUMMARISE });
    await w.during(w.bridge.wait(job_id, 120_000), 120_000);
    const file = await w.ask(`file?id=${job_id}&name=blob.bin`);
    expect(file.headers.get('content-type')).toBe('application/octet-stream');
    expect([...new Uint8Array(await file.arrayBuffer())]).toEqual([0xff, 0xfe, 0x00]);
    expect((await w.ask(`file?id=${job_id}&name=nothing`)).status).toBe(404);
  });

  it('stops a job, and stopping it again answers the same', async () => {
    const w = await paged();
    const { job_id } = await w.bridge.start({ run: SUMMARISE });
    const first = await w.json<{ state: string }>('job', { action: 'stop', id: job_id });
    const second = await w.json<{ state: string }>('job', { action: 'stop', id: job_id });
    expect(first.state).toBe('cancelled');
    expect(second.state).toBe('cancelled');
  });

  it('takes no change but a stop: a job is closed by who runs it, and one closed leaves the page', async () => {
    const w = await paged();
    const { job_id } = await w.bridge.start({ run: SUMMARISE });
    expect((await w.ask('job', { action: 'close', id: job_id })).status).toBe(400);
    expect((await w.state()).jobs).toHaveLength(1);
    await w.bridge.stop(job_id);
    await w.bridge.close(job_id);
    expect((await w.state()).jobs).toEqual([]);
    expect((await w.ask(`job?id=${job_id}`)).status).toBe(404);
  });

  it('refuses a job that is not of this project, and a change that is no change', async () => {
    const w = await paged();
    expect((await w.ask('job?id=nothing')).status).toBe(404);
    expect((await w.ask('job')).status).toBe(400);
    expect((await w.ask('job', { action: 'stop', id: 'nothing' })).status).toBe(404);
    expect((await w.ask('job', { action: 'delete', id: 'x' })).status).toBe(400);
    expect((await w.ask('elsewhere')).status).toBe(404);
  });

  it('in a browser: lists the jobs, shows the one chosen with its steps and files, and stops one that runs', async () => {
    const w = await paged();
    w.donor(donorA);
    const done = await w.bridge.start({ run: SUMMARISE });
    await w.during(w.bridge.wait(done.job_id, 120_000), 120_000);
    const waiting = await w.bridge.start({ run: { kind: 'command', argv: ['make'] }, needs: { egress: ['example.org'] } });

    const page = await openPage(HTML, `${w.at}/#${TOKEN}`);
    expect(page.at('count').textContent).toBe('2 kept, 1 open');
    expect(page.at('list').textContent).toContain('make');
    expect(page.at('list').textContent).toContain('✓ done');
    expect(page.at('detail').textContent).toContain('Choose a job');

    await page.at(`job ${done.job_id}`).fire('click');
    expect(page.at('summary').textContent).toMatch(/^✓ done Done /);
    expect(page.at('message').textContent).toBe('Summary written.');
    expect(page.at('files').textContent).toContain('summary.md');
    // Every step it went through, the first from when it was sent, and how long each took.
    expect(page.at('detail').textContent).toMatch(/Timelinequeuedabout \d+sleased\d+srunning\d+sdone.* ago/);

    await page.at(`job ${waiting.job_id}`).fire('click');
    expect(page.at('detail').textContent).toContain('may reach example.org');
    await page.at('stop').fire('click');
    expect(page.at('summary').textContent).toMatch(/^· cancelled Cancelled /);
    expect((await w.bridge.status(waiting.job_id)).state).toBe('cancelled');
  });

  it('in a browser: a job that ended has no button, and one closed elsewhere is gone at the next look', async () => {
    const w = await paged();
    const { job_id } = await w.bridge.start({ run: SUMMARISE });
    await w.bridge.stop(job_id);
    const page = await openPage(HTML, `${w.at}/#${TOKEN}`);
    await page.at(`job ${job_id}`).fire('click');
    expect(page.at('detail').all().filter((one) => one.tag === 'button')).toEqual([]);
    await w.bridge.close(job_id);
    await page.refresh();
    expect(page.at('list').textContent).toContain('No job yet');
    expect(page.at('detail').textContent).toBe('');
  });
});
