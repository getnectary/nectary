// The page of a machine that lends itself, over a worker that is told what it holds.

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Approvals, markOf, type Ask } from '../../src/cli/approvals.ts';
import { workerFront, workerPage, WorkerPageView, type WorkerState } from '../../src/cli/worker-page.ts';
import type { NodeContact } from '../../src/cli/worker-view.ts';
import { pageHtml } from '../../src/cli/pages.ts';
import { EventLog } from '../../src/cli/screen.ts';
import { parsePolicy, type WorkerSnapshot } from '../../src/worker/index.ts';
import { browserCertificate, Door, FrontServer, setupId, Tickets, type KeptPassword } from '../../src/node/index.ts';
import { fingerprint } from '../../src/protocol/index.ts';
import { newKeyPair, SeededRandom, T0, VirtualClock } from '../../src/testkit/index.ts';
import { Browser, openPage, pastTheWarning, seenIn } from './page-dom.ts';
import { englishIn } from './page-texts.ts';

const keys = new SeededRandom(9701);
const worker = newKeyPair(keys);
const laptop = newKeyPair(keys);
const other = newKeyPair(keys);
const TOKEN = 'd'.repeat(43);
const HTML = pageHtml('worker-page.html');
const GCC = `gcc@sha256:${'c'.repeat(64)}`;
const open: Array<{ close(): Promise<void> }> = [];
const dirs: string[] = [];
const JOB = 'a'.repeat(32);

afterEach(async () => {
  await Promise.all(open.splice(0).map((page) => page.close()));
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function paged(names: () => Promise<unknown> = async () => [{ key: laptop.id, name: 'laptop' }]) {
  const clock = new VirtualClock(T0);
  const log = new EventLog(null);
  const written = {
    queens: { [laptop.id]: { kinds: ['command', 'agent'], sandboxes: ['docker', 'host'], egress: ['example.org'] }, [other.id]: { kinds: ['command'], sandboxes: ['docker'] } },
    adapters: ['claude'],
    images: [GCC],
    image_notes: 'gcc 12, make',
    resources: { cpu: 4, memory_mb: 8192 },
    egress: [],
    max_wall_s: 7200,
    max_out_bytes: 1_000_000,
    slots: 2,
    keep_idle_ms: 0,
  };
  const policy = parsePolicy(written);
  const dir = mkdtempSync(join(tmpdir(), 'nectary-worker-page-'));
  dirs.push(dir);
  const policyFile = join(dir, 'policy.json');
  writeFileSync(policyFile, JSON.stringify(written));
  /** What the node says that jobs ask. */
  const asks: unknown[] = [];
  const told: string[] = [];
  let changes = 0;
  const approvals = new Approvals({ policyFile, asked: async () => structuredClone(asks), clock, onAsk: (ask) => void told.push(ask.job_id), onChange: () => void (changes += 1) });
  const snapshot: WorkerSnapshot = { policy, free_slots: 1, paused: [], jobs: [] };
  const contact: NodeContact = { answers: true, since_ms: T0 };
  let asked = 0;
  const view = new WorkerPageView({ machine: 'box', approvals, key: worker.id, node: 'https://node.example:7443/#pin', policyFile: '/home/me/.nectary/worker/policy.json', clock, log, names: () => ((asked += 1), names()) });
  const tickets = new Tickets(clock, new SeededRandom(4));
  const page = workerPage({ view, token: TOKEN, tickets });
  open.push(page);
  const at = await page.listen();
  const ask = (path: string, token = TOKEN, method = 'GET', body: unknown = {}) => fetch(`${at}/${path}`, { method, headers: { authorization: `Bearer ${token}` }, ...(method === 'GET' ? {} : { body: JSON.stringify(body) }) });
  return {
    at,
    ask,
    clock,
    log,
    view,
    snapshot,
    contact,
    asks,
    told,
    changes: () => changes,
    look: () => approvals.look(),
    allow: async (body: unknown) => (await ask('allow', TOKEN, 'POST', body)).status,
    policy: () => JSON.parse(readFileSync(policyFile, 'utf8')) as { queens: Record<string, { egress?: string[]; setups?: string[]; images?: string }>; grants?: Record<string, unknown> },
    asked: () => asked,
    begin: () => view.begin({ snapshot: () => snapshot, contact: () => contact }),
    state: async () => (await (await ask('state')).json()) as WorkerState,
    browser: (browser?: Browser) => openPage(HTML, `${at}/#${tickets.give()}`, browser),
  };
}

describe('the page of a machine that lends itself', () => {
  it('answers nothing but the empty page without its token, and has nothing that starts, stops or changes a job', async () => {
    const w = await paged();
    expect((await fetch(`${w.at}/`)).status).toBe(200);
    expect((await w.ask('state', 'wrong')).status).toBe(401);
    for (const path of ['state', 'job', 'policy']) expect((await w.ask(path, TOKEN, 'POST')).status, path).toBe(404);
    const page = await openPage(HTML, `${w.at}/`);
    expect(page.at('notice').textContent).toContain('nectary worker page');
    expect(page.at('content').hidden).toBe(true);
  });

  it('says what it is at until it takes work, and then what it lends and to whom', async () => {
    const w = await paged();
    w.view.doing = 'getting a small image to begin with, some 55 MB';
    const page = await w.browser();
    expect(page.at('node').textContent).toBe('node.example:7443 ◌ getting ready');
    expect(page.at('doing').textContent).toBe('Now: getting a small image to begin with, some 55 MB');

    w.begin();
    await page.refresh();
    expect(page.at('doing').hidden).toBe(true);
    expect(page.at('node').textContent).toBe('node.example:7443 ✓ connected for 0s');
    expect(page.at('jobs').textContent).toBe('Nothing now. Jobs come by themselves.');
    expect(page.at('lends').textContent).toContain('4 CPUs, 8.0 GB');
    expect(page.at('lends').textContent).toContain('gcc 12, make');
    expect(page.at('works').textContent).toContain(`laptop ${fingerprint(laptop.id)}commands and agents, in Docker, apart from the rest or directly on this machine, as you`);
    expect(page.at('works').textContent).toContain('may also reach example.org');
    // One that the node gives no name is known by its key.
    expect(page.at('works').textContent).toContain(`${fingerprint(other.id)}commands, in Docker`);
    expect(page.at('print').textContent).toContain(fingerprint(worker.id));
    expect(page.at('policy').textContent).toContain('/home/me/.nectary/worker/policy.json');
  });

  it('shows what runs with what it last printed, what is kept, and what happened lately', async () => {
    const w = await paged();
    w.begin();
    const base = { queen: laptop.id, kind: 'command' as const, seq: 0, since_ms: T0 };
    w.snapshot.jobs.push({ ...base, job_id: 'a'.repeat(32), phase: 'running', output_at_ms: T0 + 60_000, tail: 'compiling\n<b>half</b> way\n' }, { ...base, job_id: 'b'.repeat(32), phase: 'idle', output_at_ms: null, tail: 'old words' }, { ...base, job_id: 'c'.repeat(32), kind: 'agent', phase: 'idle', output_at_ms: null, tail: '', ended: 'failed', kept_until_ms: T0 + 1_865_000 });
    w.log.add(T0, 'connected to the node');
    w.log.add(T0, `job aaaaaaaa started, for queen ${fingerprint(laptop.id)}`);
    w.clock.advance(65_000);
    const page = await w.browser();
    expect(page.at('jobs-count').textContent).toBe('1');
    expect(page.at('jobs').textContent).toContain('● running for 1m 5s · command of laptop · aaaaaaaa');
    expect(page.at('jobs').textContent).toContain('last output 5s ago');
    expect(page.at('jobs').textContent).toContain('compiling\n<b>half</b> way');
    expect(page.at('jobs').textContent).toContain('✓ done, kept for a follow-up');
    expect(page.at('jobs').textContent).toContain('✕ failed, kept for a follow-up for 1m 5s · agent of laptop · cccccccc');
    expect(page.at('jobs').textContent).toContain('dropped in 30m 0s at most, or once its queen closes it');
    expect(page.at('jobs').textContent).not.toContain('old words');
    expect(page.at('lately').textContent).toBe('job aaaaaaaa started, for laptop 1m 5s agoconnected to the node 1m 5s ago');

    Object.assign(w.contact, { answers: false, since_ms: T0 + 65_000 });
    w.snapshot.paused.push({ adapter: 'claude', why: 'not_logged_in', until_ms: null });
    await page.refresh();
    expect(page.at('node').textContent).toContain('✕ no answer for 0s: what runs goes on');
    expect(page.at('lends').textContent).toContain('claude paused: not logged in');
  });

  it('names come from the node: asked for now and then, shown only when they are names, and missed without harm', async () => {
    let answer: () => Promise<unknown> = async () => Promise.reject(new Error('no answer'));
    const w = await paged(() => answer());
    w.begin();
    expect((await w.state()).works_for[0]).not.toHaveProperty('name');
    await w.state();
    expect(w.asked()).toBe(1);
    answer = async () => [{ key: laptop.id, name: 'laptop' }, { key: other.id, name: 'x\u001b[2J' }, null, 'junk'];
    w.clock.advance(5_000);
    await w.state();
    expect((await w.state()).works_for.map((one) => one.name)).toEqual(['laptop', undefined]);
    answer = async () => Promise.reject(new Error('no answer'));
    w.clock.advance(60_000);
    await w.state();
    expect((await w.state()).works_for[0]!.name).toBe('laptop');
    expect(w.asked()).toBe(3);
  });
});

const ASK: Ask = { job_id: JOB, queen: laptop.id, hosts: ['repo.example', 'files.example'], queen_name: 'laptop' };
const SETUP = 'apt-get update\napt-get install -y ninja\n';

describe('a job that waits for its owner to say yes', () => {
  it('is shown with all it asks, and once is that job alone: sent twice it is one leave', async () => {
    const w = await paged();
    w.begin();
    w.asks.push(ASK);
    await w.look();
    const page = await w.browser();
    expect(page.at('asking').hidden).toBe(false);
    expect(page.at('asks').textContent).toContain(`laptop ${fingerprint(laptop.id)} asks, for its job aaaaaaaa:to reach repo.example and files.example`);
    expect(page.at('asks').textContent).toContain('Every job of laptop from now on may reach repo.example and files.example.');
    await page.at(`once ${JOB}`).fire('click');
    expect(w.policy().grants).toEqual({ [JOB]: { queen: laptop.id, egress: ASK.hosts } });
    expect(w.policy().queens[laptop.id]!.egress).toEqual(['example.org']);
    // The node goes on naming it until the worker told it so.
    expect(page.at('asking').hidden).toBe(true);
    expect(await w.allow({ job_id: JOB, mark: markOf(ASK), how: 'once' })).toBe(200);
    expect(w.changes()).toBe(1);
  });

  it('always is every job of that queen, of no other, and is asked once more before', async () => {
    const w = await paged();
    w.begin();
    w.asks.push({ ...ASK, image: GCC });
    await w.look();
    const page = await w.browser();
    await page.at(`always ${JOB}`).fire('click');
    expect(w.changes()).toBe(0);
    expect(page.at(`always ${JOB}`).textContent).toBe('Always, from now on?');
    await page.at(`always ${JOB}`).fire('click');
    const { queens, grants } = w.policy();
    expect(queens[laptop.id]).toMatchObject({ egress: ['example.org', ...ASK.hosts], images: 'any' });
    expect(queens[other.id]).toEqual({ kinds: ['command'], sandboxes: ['docker'] });
    expect(grants).toBeUndefined();
    expect(await w.allow({ job_id: JOB, mark: markOf({ ...ASK, image: GCC }), how: 'always' })).toBe(200);
    expect(w.changes()).toBe(1);
  });

  it('a setup is shown whole, with what would hide in it, and always lets that one and no other', async () => {
    const w = await paged();
    w.begin();
    const lines = Array.from({ length: 200 }, (_, n) => `echo ${n}`).join('\n');
    const sly = `${SETUP}${lines}\n# \u202e\u200bend\u001b[2K\rrm -rf /`;
    w.asks.push({ job_id: JOB, queen: laptop.id, hosts: [], setup: sly });
    await w.look();
    const page = await w.browser();
    const shown = page.at('asks').textContent;
    expect(shown).toContain(`${SETUP}${lines}`);
    expect(shown).toContain('# <U+202E><U+200B>end<U+000D>rm -rf /');
    await page.at(`always ${JOB}`).fire('click');
    await page.at(`always ${JOB}`).fire('click');
    expect(w.policy().queens[laptop.id]!.setups).toEqual([setupId(sly)]);
  });

  it('a leave is for what was shown: not for what the job asks since, nor for one that waits no more', async () => {
    const w = await paged();
    w.begin();
    w.asks.push(ASK);
    await w.look();
    const page = await w.browser();
    w.asks.splice(0, 1, { ...ASK, hosts: ['elsewhere.example'] });
    await w.look();
    await page.at(`once ${JOB}`).fire('click');
    expect(page.at('notice').textContent).toContain('something else than what was shown');
    expect(page.at('asks').textContent).toContain('elsewhere.example');
    w.asks.splice(0);
    await w.look();
    expect(await w.allow({ job_id: JOB, mark: markOf(ASK), how: 'once' })).toBe(404);
    for (const bad of [{ job_id: JOB, mark: markOf(ASK) }, { job_id: JOB, mark: markOf(ASK), how: 'ever' }, { job_id: '../x', mark: markOf(ASK), how: 'once' }, { job_id: JOB, mark: markOf(ASK), how: 'always', any_setup: true }]) expect(await w.allow(bad)).toBe(400);
    expect(w.changes()).toBe(0);
  });

  it('what the node says is not taken as it comes, nor an image from where this machine pulls none', async () => {
    const w = await paged();
    w.begin();
    const evil = { ...ASK, job_id: 'b'.repeat(32), image: `registry.evil.example/x@sha256:${'d'.repeat(64)}` };
    w.asks.push({ ...ASK, queen: worker.id }, { ...ASK, hosts: ['a b;c'] }, { ...ASK, job_id: '__proto__' }, null, 'junk', evil);
    await w.look();
    expect((await w.state()).asks.map(({ job_id }) => job_id)).toEqual([evil.job_id]);
    expect(await w.allow({ job_id: evil.job_id, mark: markOf(evil), how: 'once' })).toBe(403);
    expect(w.changes()).toBe(0);
  });

  it('is told of once, whether anybody looks at the page or not, and stays shown while the node does not answer', async () => {
    const w = await paged();
    w.begin();
    w.asks.push(ASK);
    await w.look();
    await w.look();
    expect(w.told).toEqual([JOB]);
    // It cannot be copied, so the call fails.
    w.asks.splice(0, 1, Promise.resolve());
    await w.look();
    expect((await w.state()).asks).toHaveLength(1);
  });
});

describe('the page of a machine with no screen, from another one', () => {
  async function fronted() {
    const w = await paged();
    w.begin();
    let kept: KeptPassword | null = null;
    const door = new Door({ of: { it: 'this machine', machine: 'that machine', page: 'nectary worker page' }, clock: w.clock, random: new SeededRandom(5), kept: () => kept, keep: (password) => void (kept = password), say: () => undefined, cost: { n: 2, r: 1, p: 1 } });
    const server = new FrontServer({ page: workerFront(w.view, door, 'test'), tls: browserCertificate(new Uint8Array(32).fill(7)), onProblem: () => undefined });
    open.push(server);
    const url = `https://127.0.0.1:${await server.listen(0, '127.0.0.1')}`;
    return { ...w, door, url, visit: (browser: Browser) => openPage(HTML, `${url}/`, browser) };
  }

  it('says nothing of the machine until the code has set a password, and then does what the one of the machine does', async () => {
    const w = await fronted();
    w.asks.push(ASK);
    await w.look();
    const browser = new Browser(pastTheWarning);
    const page = await w.visit(browser);
    expect([page.at('first').hidden, page.at('enter').hidden, page.at('content').hidden]).toEqual([false, true, true]);
    for (const [method, path] of [['GET', 'state'], ['POST', 'allow']] as const) expect((await pastTheWarning(`${w.url}/${path}`, { method, ...(method === 'GET' ? {} : { body: '{}' }) })).status).toBe(401);

    page.at('first-code').value = w.door.code!;
    page.at('first-password').value = 'a good long one';
    await page.at('first-form').fire('submit');
    expect(page.at('notice').textContent).toBe('');
    expect(page.at('title').textContent).toBe('worker: box runs jobs');
    await page.at(`once ${JOB}`).fire('click');
    expect(w.policy().grants).toHaveProperty(JOB);

    // Another browser needs the password, and one that leaves is out.
    const second = await w.visit(new Browser(pastTheWarning));
    expect(second.at('enter').hidden).toBe(false);
    second.at('enter-password').value = 'not this one';
    await second.at('enter-form').fire('submit');
    expect(second.at('notice').textContent).toBe('that is not the password');
    await page.at('leave').fire('click');
    expect([page.at('content').hidden, page.at('enter').hidden]).toEqual([true, false]);
  });

  it('takes no call that a site of others has a browser make, nor an address, and keeps its cookie from scripts', async () => {
    const w = await fronted();
    const browser = new Browser(pastTheWarning);
    const send = (path: string, body: unknown, headers: Record<string, string> = {}) => browser.fetch(`${w.url}/${path}`, { method: 'POST', body: JSON.stringify(body), headers });
    expect((await send('first', { code: w.door.code, password: 'a good long one', address: 'https://192.168.1.5:7444' })).status).toBe(400);
    const entered = await send('first', { code: w.door.code, password: 'a good long one' });
    expect(entered.headers.get('set-cookie')).toMatch(/^__Host-nectary-test=.*; HttpOnly; Secure; SameSite=Strict$/);
    expect((await send('allow', { job_id: JOB, mark: '0'.repeat(64), how: 'once' }, { origin: 'https://evil.example' })).status).toBe(403);
    expect((await send('allow', { job_id: JOB, mark: '0'.repeat(64), how: 'once' }, { 'sec-fetch-site': 'cross-site' })).status).toBe(403);
    expect((await send('allow', { job_id: JOB, mark: '0'.repeat(64), how: 'once' })).status).toBe(404);
    expect((await browser.fetch(`${w.url}/`)).headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
  });
});

describe('the page of a worker in Spanish', () => {
  it('says all of it in Spanish, with what runs, what waits for a yes and its queens, but for what others wrote', async () => {
    const w = await paged();
    w.view.doing = 'getting a small image to begin with, some 55 MB';
    const browser = new Browser(fetch, 'es-ES');
    const page = await w.browser(browser);
    expect(page.whole.lang).toBe('es');
    expect(page.at('doing').textContent).toBe('Ahora: descargando una imagen pequeña para empezar, de unos 55 MB');
    expect(page.at('node').textContent).toBe('node.example:7443 ◌ preparándose');
    expect(englishIn(seenIn(page.whole).filter((text) => text !== 'English'))).toEqual([]);

    w.begin();
    const base = { queen: laptop.id, kind: 'command' as const, seq: 0, since_ms: T0 };
    w.snapshot.jobs.push({ ...base, job_id: 'a'.repeat(32), phase: 'running', output_at_ms: T0 + 60_000, tail: 'xyzzy' }, { ...base, job_id: 'b'.repeat(32), phase: 'waiting', output_at_ms: null, tail: '' }, { ...base, job_id: 'd'.repeat(32), seq: 2, phase: 'sending', output_at_ms: null, tail: '' }, { ...base, job_id: 'c'.repeat(32), kind: 'agent', phase: 'idle', output_at_ms: null, tail: '', ended: 'failed', kept_until_ms: T0 + 1_865_000 });
    w.snapshot.paused.push({ adapter: 'claude', why: 'not_logged_in', until_ms: null }, { adapter: 'kimi', why: 'rate_limited', until_ms: T0 + 100_000 });
    w.log.add(T0, 'connected to the node');
    w.log.add(T0, `job aaaaaaaa started, for queen ${fingerprint(laptop.id)}`);
    w.asks.push({ ...ASK, image: GCC, setup: 'xyzzy' });
    await w.look();
    w.clock.advance(65_000);
    await page.refresh();
    expect(page.at('title').textContent).toBe('worker: box ejecuta jobs');
    const jobs = page.at('jobs').textContent;
    expect(jobs).toContain('● en marcha desde hace 1 min 5 s · comando de laptop · aaaaaaaaúltima salida hace 5 s');
    expect(jobs).toContain('✕ fallido, guardado por si continúa desde hace 1 min 5 s · agente de laptop · cccccccc');
    expect(jobs).toContain('se borra dentro de 30 min 0 s como mucho, o cuando su queen lo cierre');
    expect(page.at('lately').textContent).toBe('job aaaaaaaa empezó, para laptop hace 1 min 5 sconectado al nodo hace 1 min 5 s');
    expect(page.at('works').textContent).toContain('comandos y agentes, en Docker, aparte de lo demás o directamente en esta máquina, con tu usuario');
    expect(page.at('asks').textContent).toContain('De ahora en adelante, cualquier job de laptop podrá llegar a repo.example y files.example, ejecutarse en cualquier imagen pública que indique y ejecutar este setup, y ningún otro.');
    expect(page.at('lends').textContent).toContain('4 CPU, 8,0 GB');
    expect(englishIn(seenIn(page.whole).filter((text) => text !== 'English'))).toEqual([]);

    await page.at('language').fire('click');
    expect(page.at('title').textContent).toBe('worker: box runs jobs');
    expect((await w.browser(browser)).at('lately').textContent).toContain('connected to the node 1m 5s ago');
  });
});
