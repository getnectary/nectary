import { afterEach, describe, expect, it } from 'vitest';
import { MemoryJournal } from '../../src/bridge/index.ts';
import { pageHtml } from '../../src/cli/pages.ts';
import type { GivenRow } from '../../src/cli/joined.ts';
import type { Lines } from '../../src/cli/lend-line.ts';
import { MAX_JOBS_LISTED, queenPage, type JobDetail, type QueenState } from '../../src/cli/queen-page.ts';
import { pageJson, Tickets, type LocalPage } from '../../src/node/index.ts';
import { SeededRandom } from '../../src/testkit/index.ts';
import { donorA, project, SUMMARISE, world } from '../bridge/world.ts';
import { Browser, openPage, seenIn } from './page-dom.ts';
import { englishIn } from './page-texts.ts';

const TOKEN = 'j'.repeat(43);
const HTML = pageHtml('queen-page.html');
const P = `project=${encodeURIComponent(project.id)}`;
const open: LocalPage[] = [];

afterEach(async () => {
  await Promise.all(open.splice(0).map((page) => page.close()));
});

async function paged(options: Parameters<typeof world>[0] = {}) {
  const w = world(options);
  const tickets = new Tickets(w.clock, new SeededRandom(3));
  const joined: string[] = [];
  const given: GivenRow[] = [];
  const asked = new Map<string, string>();
  /** As the real ones, with no node behind: the same request again is the same line. */
  const lines: Lines = {
    invite: async (request, name) => {
      const id = asked.get(request) ?? String(asked.size + 1).repeat(64);
      if (!asked.has(request)) given.push({ id, ...(name === undefined ? {} : { name }), until_ms: w.clock.nowMs() + 3_600_000 });
      asked.set(request, id);
      return { id, code: `nectary1.${request}`, install: 'curl -sSf https://node.example:7443/install | sh -s --', until_ms: w.clock.nowMs() + 3_600_000, alone: false };
    },
    takeBack: (id) => void given.splice(0, given.length, ...given.filter((one) => one.id !== id)),
    invitations: () => given,
  };
  const mine = { dir: '/home/me/.nectary/project', id: project.id, node: 'https://node.example:7443/#key', bridge: w.bridge, takeIn: async () => void joined.push('asked'), lines };
  const projects: Array<typeof mine | { dir: string; error: string }> = [mine];
  const page = queenPage({ projects: { all: () => projects }, clock: w.clock, token: TOKEN, tickets });
  open.push(page);
  const at = await page.listen();
  const ask = (path: string, body?: unknown, token = TOKEN) =>
    fetch(`${at}/${path}`, { method: body === undefined ? 'GET' : 'POST', headers: { authorization: `Bearer ${token}` }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const json = async <T>(path: string, body?: unknown): Promise<T> => (await ask(path, body)).json() as Promise<T>;
  const state = () => json<QueenState>('state');
  return { ...w, at, ask, json, tickets, joined, given, projects, state, first: async () => (await state()).projects[0]!, detail: (id: string) => json<JobDetail>(`job?${P}&id=${id}`), browser: (browser?: Browser) => openPage(HTML, `${at}/#${tickets.give()}`, browser) };
}

describe('the page of a machine that sends work', () => {
  it('answers nothing but the empty page without its token', async () => {
    const w = await paged();
    expect((await fetch(`${w.at}/`)).status).toBe(200);
    for (const path of ['state', `job?${P}&id=x`, `file?${P}&id=x&name=y`]) expect((await w.ask(path, undefined, 'wrong')).status).toBe(401);
    expect((await w.ask('job', { action: 'stop', project: project.id, id: 'x' }, 'wrong')).status).toBe(401);
  });

  it('lists the jobs the project started, the newest first, each with what it was started with and how it is', async () => {
    const w = await paged();
    const first = await w.bridge.start({ run: { kind: 'command', argv: ['make', 'test'] } });
    await w.clock.advanceAsync(1_000);
    const second = await w.bridge.start({ run: SUMMARISE });
    const { jobs, more } = await w.first();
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
    const { jobs, more } = await w.first();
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
    expect(running.row.donor).toMatch(/^worker /);

    await w.during(w.bridge.wait(job_id, 120_000), 120_000);
    const done = await w.detail(job_id);
    expect(done).toMatchObject({ settled: true, view: { state: 'done' }, result: { status: 'done', message: 'Summary written.' } });
    expect(done.view.timeline.map((entry) => entry.to)).toEqual(['leased', 'running', 'done']);
    expect(done.result!.files.map((file) => file.name).sort()).toEqual(['big.txt', 'blob.bin', 'summary.md']);
  });

  it('says that the folder of a failed agent job is kept, and stops saying so when it goes, however often it is asked', async () => {
    const w = await paged({ script: { end: { kind: 'crash', at_ms: 1_000, error: 'out of memory' } } });
    w.donor(donorA);
    const { job_id } = await w.bridge.start({ run: SUMMARISE });
    // The donor of this world keeps a folder for an hour.
    await w.clock.advanceAsync(3_600_000 - 5_000);
    expect((await w.first()).jobs[0]).toMatchObject({ state: 'failed', summary: expect.stringMatching(/Its folder is kept on worker /) });
    expect((await w.detail(job_id)).view.summary).toMatch(/Its folder is kept on worker /);
    await w.clock.advanceAsync(6_000);
    expect((await w.first()).jobs[0]).toMatchObject({ state: 'failed', summary: expect.stringMatching(/Its folder is no longer kept/) });
  });

  it('hands over a file of the result as bytes to save, never as something a browser would show', async () => {
    const w = await paged();
    w.donor(donorA);
    const { job_id } = await w.bridge.start({ run: SUMMARISE });
    await w.during(w.bridge.wait(job_id, 120_000), 120_000);
    const file = await w.ask(`file?${P}&id=${job_id}&name=blob.bin`);
    expect(file.headers.get('content-type')).toBe('application/octet-stream');
    expect([...new Uint8Array(await file.arrayBuffer())]).toEqual([0xff, 0xfe, 0x00]);
    expect((await w.ask(`file?${P}&id=${job_id}&name=nothing`)).status).toBe(404);
  });

  it('stops a job, and stopping it again answers the same', async () => {
    const w = await paged();
    const { job_id } = await w.bridge.start({ run: SUMMARISE });
    const first = await w.json<{ state: string }>('job', { action: 'stop', project: project.id, id: job_id });
    const second = await w.json<{ state: string }>('job', { action: 'stop', project: project.id, id: job_id });
    expect(first.state).toBe('cancelled');
    expect(second.state).toBe('cancelled');
  });

  it('takes no change but a stop: a job is closed by who runs it, and one closed leaves the page', async () => {
    const w = await paged();
    const { job_id } = await w.bridge.start({ run: SUMMARISE });
    expect((await w.ask('job', { action: 'close', project: project.id, id: job_id })).status).toBe(400);
    expect((await w.first()).jobs).toHaveLength(1);
    await w.bridge.stop(job_id);
    await w.bridge.close(job_id);
    expect((await w.first()).jobs).toEqual([]);
    expect((await w.ask(`job?${P}&id=${job_id}`)).status).toBe(404);
  });

  it('refuses a job that is not of this project, and a change that is no change', async () => {
    const w = await paged();
    expect((await w.ask(`job?${P}&id=nothing`)).status).toBe(404);
    expect((await w.ask('job')).status).toBe(400);
    expect((await w.ask('job?project=another&id=x')).status).toBe(404);
    expect((await w.ask('job', { action: 'stop', project: project.id, id: 'nothing' })).status).toBe(404);
    expect((await w.ask('job', { action: 'delete', project: project.id, id: 'x' })).status).toBe(400);
    expect((await w.ask('elsewhere')).status).toBe(404);
  });

  it('lets a browser in by a ticket, good once and for two minutes, and never by the token in an address', async () => {
    const w = await paged();
    const enter = (ticket: string) => fetch(`${w.at}/enter`, { method: 'POST', body: JSON.stringify({ ticket }) });
    const ticket = w.tickets.give();
    expect(await (await enter(ticket)).json()).toEqual({ token: TOKEN });
    expect((await enter(ticket)).status).toBe(401);
    expect((await enter(TOKEN)).status).toBe(401);
    const late = w.tickets.give();
    await w.clock.advanceAsync(120_000);
    expect((await enter(late)).status).toBe(401);
    expect((await fetch(`${w.at}/enter`, { method: 'POST', headers: { origin: 'https://evil.example' }, body: JSON.stringify({ ticket: w.tickets.give() }) })).status).toBe(403);
    expect((await enter('')).status).toBe(400);

    const page = await openPage(HTML, `${w.at}/`);
    expect(page.at('notice').textContent).toContain('This browser is not let in yet');
    expect(page.at('notice').textContent).toContain('nectary queen');
    expect(page.at('content').hidden).toBe(true);
  });

  it('shows the machines that work for it, takes in those who joined, and why a project shows nothing', async () => {
    const w = await paged();
    w.projects.push({ dir: '/home/me/app/.nectary', error: 'its key is gone' });
    w.donor(donorA);
    await w.clock.advanceAsync(1_000);
    const { projects } = await w.state();
    expect(w.joined).toEqual(['asked']);
    expect(projects[0]).toMatchObject({ name: 'this machine', node: 'https://node.example:7443', donors: [{ donor: donorA.id, online: true, free_slots: 1, runs: 'runs commands, fake' }, { online: false, last_seen_ms: null }] });
    expect(projects[1]).toMatchObject({ name: '/home/me/app', error: 'its key is gone', jobs: [] });
    const page = await w.browser();
    expect(page.at('donors-count').textContent).toBe('1 of 2 online');
    expect(page.at('donors').textContent).toContain('✓ ready · 1 free slot');
    expect(page.at('donors').textContent).toContain('· offline · never seen');
    expect(page.at('list').textContent).toContain('/home/me/appits key is gone');
    expect(page.at('node').textContent).toBe('through https://node.example:7443');
    expect(page.at('example').textContent).toContain('nectary jobs start -- ');
  });

  it('gives the line for a machine that lends itself, with what it may run at its end, and says when it is in', async () => {
    const w = await paged();
    const page = await w.browser();
    // It has machines: the way to another is there when it is asked for.
    expect(page.at('lender').hidden).toBe(true);
    await page.at('add-lender').fire('click');
    expect(page.at('lender').hidden).toBe(false);
    page.at('lend-name').value = 'linux';
    // Any of them but Claude runs any command: the box for that is ticked and cannot be cleared.
    page.at('may-qwen').checked = true;
    await page.at('may-qwen').fire('change');
    expect([page.at('may-any').checked, page.at('may-any').disabled]).toEqual([true, true]);
    page.at('may-qwen').checked = false;
    page.at('may-kimi').checked = true;
    await page.at('may-kimi').fire('change');
    await page.at('lend').fire('submit');
    const code = page.at('made').all().find((one) => one.tag === 'code')!.textContent;
    expect(code).toMatch(/^curl -sSf https:\/\/node\.example:7443\/install \| sh -s -- nectary1\.[0-9a-f]{32} --host --agent kimi --any-command$/);
    expect(page.at('made').textContent).toContain('a terminal of linux');
    expect(page.at('made').textContent).toContain('waiting for it to come in');
    // Opened again, the page has the line no more, but it says that one is out.
    expect((await w.browser()).at('out').textContent).toMatch(/^linux ◌ its line is good for 1h 0m more/);
    w.given[0] = { id: w.given[0]!.id, name: 'linux', donor: 'ab12cd34ef56' };
    await page.refresh();
    expect(page.at('made').textContent).toContain('✓ linux is in');
    expect(page.at('out').textContent).toBe('');
  });

  it('asked twice for the same line gives one, and one taken back twice is taken back; a name that is no name is refused', async () => {
    const w = await paged();
    const give = { action: 'give', project: project.id, request: 'a'.repeat(32), name: 'linux' };
    const first = await w.json<{ id: string; code: string }>('line', give);
    expect(await w.json('line', give)).toEqual(first);
    expect((await w.first()).invitations).toHaveLength(1);
    const back = { action: 'take_back', project: project.id, id: first.id };
    for (let n = 0; n < 2; n += 1) expect((await w.ask('line', back)).status).toBe(200);
    expect((await w.first()).invitations).toEqual([]);
    expect((await w.ask('line', { ...give, name: "x'; rm -rf ~" })).status).toBe(400);
    expect((await w.ask('line', { ...give, project: 'another' })).status).toBe(404);
    expect((await w.ask('line', give, 'wrong')).status).toBe(401);
  });

  it('asks the node about a job that ended now and then only, and still says how long ago it was', async () => {
    const w = await paged();
    const { job_id } = await w.bridge.start({ run: SUMMARISE });
    await w.bridge.stop(job_id);
    let asked = 0;
    const status = w.bridge.status.bind(w.bridge);
    w.bridge.status = (id) => ((asked += 1), status(id));
    for (let n = 0; n < 5; n += 1) {
      expect((await w.first()).jobs[0]).toMatchObject({ state: 'cancelled', in_state_ms: n * 3_000 });
      await w.clock.advanceAsync(3_000);
    }
    expect(asked).toBe(1);
    await w.clock.advanceAsync(30_000);
    await w.first();
    expect(asked).toBe(2);
  });

  it('in a browser: lists the jobs, shows the one chosen with its steps and files, and stops one that runs', async () => {
    const w = await paged();
    w.donor(donorA);
    const done = await w.bridge.start({ run: SUMMARISE });
    await w.during(w.bridge.wait(done.job_id, 120_000), 120_000);
    const waiting = await w.bridge.start({ run: { kind: 'command', argv: ['make'] }, needs: { egress: ['example.org'] } });

    const page = await w.browser();
    expect(page.at('count').textContent).toBe('2 kept, 1 open');
    expect(page.at('list').textContent).toContain('make');
    expect(page.at('list').textContent).toContain('✓ done');
    // With none chosen, the newest is shown.
    expect(page.at('summary').textContent).toMatch(/^◌ queued /);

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
    const page = await w.browser();
    await page.at(`job ${job_id}`).fire('click');
    expect(page.at('detail').all().filter((one) => one.tag === 'button')).toEqual([]);
    await w.bridge.close(job_id);
    await page.refresh();
    expect(page.at('list').textContent).toContain('No job yet');
    expect(page.at('detail').textContent).toContain('nectary jobs start');
  });
});

describe('the page of a queen in Spanish', () => {
  it('says all of it in Spanish, with her workers and her jobs, but for what others wrote', async () => {
    const w = await paged();
    w.donor(donorA);
    const run = { ...SUMMARISE, instructions: 'xyzzy' };
    const done = await w.bridge.start({ run });
    await w.during(w.bridge.wait(done.job_id, 120_000), 120_000);
    const waiting = await w.bridge.start({ run: { kind: 'command', argv: ['make'] }, needs: { egress: ['example.org'] } });
    const browser = new Browser(fetch, 'es-ES');
    const page = await w.browser(browser);
    const english = () => englishIn(seenIn(page.whole).filter((text) => !['English', 'Summary written.'].includes(text)));
    expect(page.whole.lang).toBe('es');
    expect(page.at('donors-count').textContent).toBe('1 de 2 en línea');
    expect(page.at('donors').textContent).toContain('✓ listo · 1 hueco libre');
    expect(page.at('donors').textContent).toContain('ejecuta comandos, fake');
    expect(page.at('count').textContent).toBe('2 guardados, 1 abierto');
    expect(page.at('summary').textContent).toMatch(/^◌ en cola En cola desde hace .*, y tal como están las cosas ningún worker conocido puede ejecutarlo: el worker \w+ no deja que un job llegue/);
    expect(page.at('detail').textContent).toContain('job de comando · 0 entradas · hasta 3 intentos');
    expect(english()).toEqual([]);

    await page.at(`job ${done.job_id}`).fire('click');
    expect(page.at('summary').textContent).toMatch(/^✓ terminado Terminado hace .*\. Tardó 50 s en el worker: .* Léelo con result; un job de agente aún puede continuar con send\.$/);
    expect(page.at('detail').textContent).toMatch(/Recorridoen colaunos \d+ sasignado\d+ sen marcha\d+ sterminadohace /);
    expect(english()).toEqual([]);

    await page.at('add-lender').fire('click');
    page.at('lend-name').value = 'linux';
    page.at('may-kimi').checked = true;
    await page.at('may-kimi').fire('change');
    await page.at('lend').fire('submit');
    const made = page.at('made').textContent;
    expect(made).toContain('Pega esto en un terminal de linux, Mac o Linux:');
    expect(made).toContain('Vale una sola vez, durante 1 h 0 min más: entra quien la ejecute primero. Lo que puede ejecutar va al final: --host --agent kimi --any-command');
    expect(english()).toEqual([]);

    await page.at(`job ${waiting.job_id}`).fire('click');
    await page.at('stop').fire('click');
    expect(page.at('summary').textContent).toMatch(/^· cancelado Cancelado hace /);
    await page.at('language').fire('click');
    expect(page.at('summary').textContent).toMatch(/^· cancelled Cancelled .* ago\.$/);
    expect((await w.browser(browser)).at('count').textContent).toBe('2 kept, 0 open');
  });

  it('a line that is out is not drawn again for the time that passes, in either language', async () => {
    for (const language of ['es', 'en']) {
      const w = await paged();
      const page = await w.browser(new Browser(fetch, language));
      page.at('lend-name').value = 'linux';
      await page.at('lend').fire('submit');
      const [row] = page.at('made').children;
      await w.clock.advanceAsync(5_000);
      await page.refresh();
      expect(page.at('made').children[0], language).toBe(row);
    }
  });

  it('hands the language that was chosen on to the page it leads to, which keeps it, and none when none was', async () => {
    const w = await paged();
    const tickets = new Tickets(w.clock, new SeededRandom(6));
    const other = queenPage({ projects: { all: () => w.projects }, clock: w.clock, token: TOKEN, tickets });
    open.push(other);
    const url = await other.listen();
    const from = queenPage({
      projects: { all: () => w.projects },
      clock: w.clock,
      token: TOKEN,
      tickets: w.tickets,
      places: async (call) => (call === 'GET /places' ? pageJson({ places: [{ name: 'node', url }] }) : call === 'POST /go' ? pageJson({ address: `${url}/#${tickets.give()}` }) : undefined),
    });
    open.push(from);
    const address = `${await from.listen()}/`;
    const go = async (browser: Browser, chosen: boolean) => {
      const page = await openPage(HTML, `${address}#${w.tickets.give()}`, browser);
      if (chosen) await page.at('language').fire('click');
      await page.at(`to ${url}`).fire('click');
      return page.gone()!;
    };
    expect(await go(new Browser(fetch, 'es-ES'), false)).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/#/);
    const gone = await go(new Browser(fetch, 'en-GB'), true);
    expect(gone).toContain('/?language=es#');
    // To a browser, the page at another port is another place: it has kept nothing of this one.
    const there = new Browser(fetch, 'en-GB');
    expect((await openPage(HTML, gone, there)).whole.lang).toBe('es');
    expect((await openPage(HTML, `${url}/`, there)).whole.lang).toBe('es');
    expect((await openPage(HTML, `${url}/?language=fr`, new Browser(fetch, 'en-GB'))).whole.lang).toBe('en');
  });
});
