// The page a node is run from: over real HTTP, on a virtual clock, by the calls the page makes and by the
// page itself.

import { readFileSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { pageServer, stateLines } from '../../src/cli/node-page.ts';
import { HttpProjectLink } from '../../src/bridge/index.ts';
import { DEFAULT_LEASE_MS, MAX_WAITING, Tickets, WAITING_MS, type Admitted, type Offer } from '../../src/node/index.ts';
import { fingerprint, sha256Hex, type JobDraft } from '../../src/protocol/index.ts';
import { commandJob, doneResult, newKeyPair, SeededRandom, sealerFor, T0 } from '../../src/testkit/index.ts';
import { Browser, seenIn } from './page-dom.ts';
import { englishIn } from './page-texts.ts';
import { closeAll, HTML, refusal, TOKEN, world as anyWorld, type WorldOptions } from './page-world.ts';

const keys = new SeededRandom(8601);
const project = newKeyPair(keys);
const donorA = newKeyPair(keys);
const donorB = newKeyPair(keys);
const sealed = sealerFor(donorA, donorB);
const OFFER: Offer = { kinds: ['command'], adapters: [], sandboxes: ['docker'], images: [], resources: { cpu: 8, memory_mb: 16_384 }, projects: [project.id], free_slots: 1 };

afterEach(closeAll);

async function world(admitted: Admitted, options: WorldOptions = {}) {
  const w = await anyWorld(admitted, options);
  return {
    ...w,
    submit: (draft: JobDraft) => {
      const { job_id, sha256 } = w.node.jobs.submit(sealed('job', { ...draft, inputs: [] }, project));
      return { job_id, sha256 };
    },
  };
}

describe('a donor that is not let in', () => {
  it('shows as waiting with its key id, is let in with a click, and takes a job at its next claim', async () => {
    const w = await world({ projects: [project.id], donors: [] });
    const donor = w.donor(donorA);
    const job = w.submit(commandJob(project, keys));
    await expect(donor.claim('a1', OFFER)).rejects.toEqual(refusal('forbidden'));
    await w.clock.advanceAsync(15_000);
    await expect(donor.claim('a1', OFFER)).rejects.toEqual(refusal('forbidden'));
    expect((await w.state()).waiting).toEqual([expect.objectContaining({ key: donorA.id, role: 'donor', times: 2, first_ms: T0, last_ms: T0 + 15_000 })]);

    const page = await w.browser();
    expect(page.at('waiting').textContent).toContain(donorA.id);
    await page.at(`let-in donor ${donorA.id}`).fire('click');
    expect(page.at('waiting').textContent).toContain('Nobody');
    expect(page.at('donors').textContent).toContain(donorA.id);

    expect(w.listed().donors).toEqual([donorA.id]);
    expect(w.said).toEqual([expect.stringMatching(new RegExp(`let in from the page: worker .* ${donorA.id}`))]);
    const { lease } = await donor.claim('a1', OFFER);
    expect(w.store.getLease(lease!.lease_id)?.job_id).toBe(job.job_id);
  });

  it('is let in by a key id written by hand, before it ever asks', async () => {
    const w = await world({ projects: [project.id], donors: [] });
    const page = await w.browser();
    page.at('add-key').value = ` ${donorA.id} `;
    await page.at('add').fire('submit');
    expect(w.listed().donors).toEqual([donorA.id]);
    page.at('add-key').value = 'ed25519:short';
    await page.at('add').fire('submit');
    expect(page.at('notice').textContent).toContain('not a key id');
  });

  it('keeps its place in the list while made-up keys ask once each, and is forgotten an hour after it gives up', async () => {
    const w = await world({ projects: [project.id], donors: [] });
    for (const id of ['a1', 'a2']) await expect(w.donor(donorA).claim(id, OFFER)).rejects.toEqual(refusal('forbidden'));
    const strangers = new SeededRandom(99);
    const ask = (): void => w.node.conduct.turnAway(newKeyPair(strangers).id, 'donor');
    for (let asked = 0; asked < 3 * MAX_WAITING; asked += 1) ask();
    const { waiting, strangers: refused } = await w.state();
    expect(waiting).toHaveLength(MAX_WAITING);
    expect(waiting.map((one) => one.key)).toContain(donorA.id);
    expect(refused).toEqual({ minute: 152, hour: 152, total: 152 });
    await w.clock.advanceAsync(120_000);
    expect((await w.state()).strangers).toEqual({ minute: 0, hour: 152, total: 152 });
    await w.clock.advanceAsync(WAITING_MS);
    expect(await w.state()).toMatchObject({ waiting: [], strangers: { minute: 0, hour: 0, total: 152 } });
  });
});

describe('a donor blocked from the page', () => {
  it('loses its session at once, its job goes to another, and it shows as blocked when it asks again', async () => {
    const w = await world({ projects: [project.id], donors: [donorA.id, donorB.id] });
    const job = w.submit(commandJob(project, keys, { attempts: 2 }));
    const a = w.donor(donorA);
    const { lease } = await a.claim('a1', OFFER);
    const page = await w.browser();
    expect(page.at('donors').textContent).toContain(`Works on ${job.job_id.slice(0, 8)}`);
    // The first click only asks.
    await page.at(`block donor ${donorA.id}`).fire('click');
    expect(w.listed().donors).toHaveLength(2);
    await page.at(`block donor ${donorA.id}`).fire('click');
    expect(w.listed().donors).toEqual([donorB.id]);

    await expect(a.heartbeat(lease!.lease_id, { counter: 1, progress: { phase: 'running' } })).rejects.toEqual(refusal('forbidden'));
    const next = await w.donor(donorB).claim('b1', OFFER);
    expect(w.store.getLease(next.lease!.lease_id)?.job_id).toBe(job.job_id);
    const { waiting, donors } = await w.state();
    expect(donors.map((one) => one.key)).toEqual([donorB.id]);
    expect(waiting).toEqual([expect.objectContaining({ key: donorA.id, taken_out_ms: T0 })]);
    // It was the node that ended its lease, not its silence.
    expect(w.node.conduct.of(donorA.id)).toEqual({});
  });

  it('the same change twice is one change, said once', async () => {
    const w = await world({ projects: [project.id], donors: [donorA.id] });
    expect(await w.change('block', 'donor', donorA.id)).toEqual({ changed: true });
    expect(await w.change('block', 'donor', donorA.id)).toEqual({ changed: false });
    expect(await w.change('let_in', 'donor', donorA.id)).toEqual({ changed: true });
    expect(await w.change('let_in', 'donor', donorA.id)).toEqual({ changed: false });
    expect(w.listed()).toEqual({ projects: [project.id], donors: [donorA.id], invitations: [], names: {} });
    expect(w.said).toHaveLength(2);
  });
});

describe('a project let in from the page', () => {
  it('can send work at once, and what it keeps is shown', async () => {
    const w = await world({ projects: [], donors: [] });
    const link = new HttpProjectLink({ url: w.url, key: project });
    await expect(link.workers()).rejects.toEqual(refusal('forbidden'));
    expect((await w.state()).waiting).toEqual([expect.objectContaining({ key: project.id, role: 'project' })]);
    await w.change('let_in', 'project', project.id);
    expect(await link.workers()).toEqual([]);
    const [shown] = (await w.state()).projects;
    expect(shown!.usage).toMatchObject({ open_jobs: 0, bytes: 0 });
    w.submit(commandJob(project, keys));
    expect((await w.state()).projects[0]!.usage).toMatchObject({ open_jobs: 1, kept_jobs: 1 });
    await w.change('block', 'project', project.id);
    await expect(link.workers()).rejects.toEqual(refusal('forbidden'));
  });
});

describe('how a key behaves', () => {
  it('one that hits a limit, sends nonsense or fakes a session shows with how often', async () => {
    const w = await world({ projects: [project.id], donors: [donorA.id] }, { maxCallsPerMinute: 3 });
    const donor = w.donor(donorA);
    await expect(donor.claim('a1', { ...OFFER, free_slots: -1 })).rejects.toEqual(refusal('bad_request'));
    await donor.claim('a2', OFFER);
    await donor.claim('a3', OFFER);
    for (const id of ['a4', 'a5']) await expect(donor.claim(id, OFFER)).rejects.toEqual(refusal('rate_limited'));
    const post = async (path: string, body: unknown) => (await fetch(w.url + path, { method: 'POST', body: JSON.stringify(body) })).json() as Promise<{ nonce: string }>;
    const { nonce } = await post('/v1/auth/challenge', { key: donorA.id, role: 'donor' });
    await post('/v1/auth/session', { key: donorA.id, role: 'donor', nonce, sig: 'A'.repeat(86) });

    const { donors, strangers } = await w.state();
    expect(donors[0]!.deeds).toEqual([
      { text: 'calls that make no sense', count: 1, odd: true },
      { text: 'calls over the limit', count: 2, odd: true },
      expect.objectContaining({ text: expect.stringContaining('wrong signature'), count: 1 }),
    ]);
    expect(strangers.total).toBe(1);
    expect((await w.browser()).at('donors').textContent).toContain('Calls over the limit: 2');
  });

  it('jobs dropped in silence, refused and failed count against the donor, the last two for the project too', async () => {
    const w = await world({ projects: [project.id], donors: [donorA.id] });
    const donor = w.donor(donorA);
    const end = async (claim: string, how: Record<string, unknown>): Promise<void> => {
      const job = w.submit(commandJob(project, keys, { attempts: 1 }));
      const { lease } = await donor.claim(claim, OFFER);
      await donor.result(lease!.lease_id, sealed('result', { ...doneResult(donorA, job), files: [], ...how } as never, donorA));
    };
    await end('a1', { status: 'failed', reason: 'command_exit_nonzero', exit_code: 1 });
    await end('a2', { status: 'refused', reason: 'policy_image' });
    await end('a3', {});
    w.submit(commandJob(project, keys, { attempts: 1 }));
    await donor.claim('a4', OFFER);
    await w.clock.advanceAsync(DEFAULT_LEASE_MS + 1_000);

    const { donors, projects } = await w.state();
    const both = [
      { text: 'jobs failed (command exit nonzero)', count: 1, odd: false },
      { text: 'jobs refused (policy image)', count: 1, odd: false },
    ];
    expect(donors[0]!.deeds).toEqual([...both, { text: 'jobs dropped in silence', count: 1, odd: false }]);
    expect(projects[0]!.deeds).toEqual(both);
  });
});

describe('who may use the page', () => {
  const block = JSON.stringify({ action: 'block', role: 'donor', key: donorA.id });

  function ask(url: string, method: string, path: string, headers: Record<string, string>, body?: string): Promise<{ status: number; body: string }> {
    const { hostname, port } = new URL(url);
    return new Promise((resolve, reject) => {
      const req = request({ hostname, port, method, path, headers }, (res) => {
        let text = '';
        res.on('data', (chunk) => (text += chunk));
        res.on('end', () => resolve({ status: res.statusCode!, body: text }));
      });
      req.on('error', reject);
      req.end(body);
    });
  }

  it('without the token nothing is told nor changed; the empty page says nothing of the node', async () => {
    const w = await world({ projects: [project.id], donors: [donorA.id] });
    for (const headers of [{}, { authorization: 'Bearer ' }, { authorization: `Bearer ${TOKEN}x` }, { authorization: TOKEN }] as Array<Record<string, string>>) {
      expect(await ask(w.at, 'GET', '/state', headers)).toMatchObject({ status: 401 });
      expect(await ask(w.at, 'POST', '/keys', headers, block)).toMatchObject({ status: 401 });
    }
    expect(await ask(w.at, 'GET', '/', {})).toEqual({ status: 200, body: HTML });
    expect(w.listed().donors).toEqual([donorA.id]);
  });

  it('not from the listener that donors and bridges use, token or not', async () => {
    const w = await world({ projects: [project.id], donors: [donorA.id] });
    const authorization = `Bearer ${TOKEN}`;
    for (const [method, path] of [['GET', '/'], ['GET', '/state'], ['POST', '/keys']] as const) {
      expect(await ask(w.url, method, path, { authorization }, method === 'POST' ? block : undefined)).toMatchObject({ status: 404 });
    }
    expect(w.listed().donors).toEqual([donorA.id]);
  });

  it('not from another site, nor under a name that is not this machine, nor changed by a GET', async () => {
    const w = await world({ projects: [project.id], donors: [donorA.id] });
    const authorization = `Bearer ${TOKEN}`;
    expect(await ask(w.at, 'POST', '/keys', { authorization, origin: 'https://evil.example' }, block)).toMatchObject({ status: 403 });
    expect(await ask(w.at, 'POST', '/keys', { authorization, origin: 'http://127.0.0.1:1' }, block)).toMatchObject({ status: 403 });
    expect(await ask(w.at, 'GET', '/state', { authorization, host: 'node.example' })).toMatchObject({ status: 403 });
    expect(await ask(w.at, 'GET', '/', { host: 'node.example' })).toMatchObject({ status: 403 });
    expect(await ask(w.at, 'GET', `/keys?action=block&role=donor&key=${donorA.id}`, { authorization })).toMatchObject({ status: 404 });
    expect(w.listed().donors).toEqual([donorA.id]);
    // Through SSH the port is that of the other end.
    expect(await ask(w.at, 'GET', '/state', { authorization, host: 'localhost:9999' })).toMatchObject({ status: 200 });
  });

  it('never listens off this machine', async () => {
    const w = await world({ projects: [], donors: [] });
    const page = pageServer(w.parts, TOKEN, new Tickets(w.clock, keys));
    await expect(page.listen(0, '0.0.0.0')).rejects.toThrow('for this machine only');
  });

  it('in a container it listens on all of it, and still answers to the names of this machine only, with its token', async () => {
    const w = await world({ projects: [], donors: [] });
    const page = pageServer({ ...w.parts, inContainer: true }, TOKEN, new Tickets(w.clock, keys));
    const at = await page.listen(0, '0.0.0.0');
    const authorization = `Bearer ${TOKEN}`;
    try {
      expect(at).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      expect(await ask(at, 'GET', '/state', { authorization })).toMatchObject({ status: 200 });
      expect(await ask(at, 'GET', '/state', {})).toMatchObject({ status: 401 });
      expect(await ask(at, 'GET', '/', { host: '192.168.1.5:7080' })).toMatchObject({ status: 403 });
    } finally {
      await page.close();
    }
  });

  it('says how much is kept, of how much when the node was given a limit', async () => {
    const w = await world({ projects: [project.id], donors: [] });
    const bytes = new Uint8Array(3 * 1024 ** 2);
    w.store.putBlob(project.id, sha256Hex(bytes), bytes);
    expect((await w.browser()).at('room').textContent).toBe('Files kept: 3.0 MB');
    expect(stateLines(await w.state())).toContain('files kept: 3 MB');
    expect(stateLines({ ...(await w.state()), room: { bytes: 0, max_bytes: 5 * 1024 ** 3 } })).toContain('files kept: 0 MB of 5120 MB');
  });
});

describe('text from others', () => {
  const EVIL = '<img src=x onerror=alert(1)>\u001b[2J';

  it('a donor that writes HTML in what it offers is shown as it wrote it, and the browser runs only the page itself', async () => {
    const w = await world({ projects: [project.id], donors: [donorA.id] });
    await w.donor(donorA).claim('a1', { ...OFFER, kinds: ['agent', 'command'], adapters: ['claude'], models: { claude: [EVIL] }, image_notes: EVIL });
    const donors = (await w.browser()).at('donors');
    expect(donors.textContent.split(EVIL)).toHaveLength(3);
    expect(new Set(donors.all().map((one) => one.tag))).toEqual(new Set(['div', 'span', 'button']));
    // The other ways text could become more than text.
    expect(HTML).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(|new Function|setAttribute/);
    const policy = (await fetch(w.at)).headers.get('content-security-policy')!;
    for (const tag of ['script', 'style']) {
      const inside = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(HTML)![1]!;
      expect(policy).toContain(`${tag}-src 'sha256-${Buffer.from(sha256Hex(new TextEncoder().encode(inside)), 'hex').toString('base64')}'`);
    }
    expect(policy).toContain("default-src 'none'");
    expect(stateLines(await w.state()).join('\n')).not.toContain('\u001b');
  });

  it('what a job was told, printed or brought back is nowhere in it', async () => {
    const w = await world({ projects: [project.id], donors: [donorA.id] });
    const donor = w.donor(donorA);
    const job = w.submit(commandJob(project, keys));
    const { lease } = await donor.claim('a1', OFFER);
    await donor.heartbeat(lease!.lease_id, { counter: 1, progress: { phase: 'running', tail: 'a line of output' } });
    const state = await w.state();
    expect(state.jobs.shown).toEqual([{ job_id: job.job_id, project: project.id, of: fingerprint(project.id), state: 'running', since_ms: T0, stalled: false, summary: expect.any(String), worker: fingerprint(donorA.id), quiet_ms: 0, sent_bytes: expect.any(Number), back_bytes: 0 }]);
    expect(JSON.stringify(state)).not.toContain('a line of output');
  });
});

describe('the panel of the whole node', () => {
  const other = newKeyPair(keys);

  it('says of each job its queen, its worker, how large it is and why it waits, and lists what runs first', async () => {
    const w = await world({ projects: [project.id, other.id], donors: [donorA.id] });
    const input = new TextEncoder().encode('x'.repeat(5_000));
    w.store.putBlob(project.id, sha256Hex(input), input);
    const draft = commandJob(project, keys, { inputs: [{ kind: 'blob', sha256: sha256Hex(input), size: input.length, path: 'x' }] });
    const envelope = sealed('job', draft, project);
    // Of another queen, sent first, for a worker that never came.
    const waits = w.node.jobs.submit(sealerFor(donorB)('job', commandJob(other, keys), other));
    await w.clock.advanceAsync(1_000);
    const runs = w.node.jobs.submit(envelope);
    const donor = w.donor(donorA);
    const { lease } = await donor.claim('a1', OFFER);
    await donor.heartbeat(lease!.lease_id, { counter: 1, progress: { phase: 'running' } });
    await w.clock.advanceAsync(4_000);
    const behind = w.submit(commandJob(project, keys));

    const { shown } = (await w.state()).jobs;
    expect(shown.map((job) => job.job_id)).toEqual([runs.job_id, waits.job_id, behind.job_id]);
    // The blob counts for what the clear part says of it: that of a sealed file, larger than what is in it.
    expect(shown[0]).toMatchObject({ of: fingerprint(project.id), worker: fingerprint(donorA.id), quiet_ms: 4_000, back_bytes: 0 });
    expect(shown[0]!.sent_bytes).toBeGreaterThan(envelope.payload.length + input.length);
    expect(shown[1]).toMatchObject({ of: fingerprint(other.id), why: 'No worker of its queen has come yet' });
    expect(shown[1]).not.toHaveProperty('worker');
    expect(shown[2]!.why).toContain(fingerprint(donorA.id));

    const page = await w.browser();
    expect(page.at('jobs-count').textContent).toBe('1 running · 2 queued');
    const jobs = page.at('jobs').textContent;
    expect(jobs).toContain(`${fingerprint(project.id)} → ${fingerprint(donorA.id)}`);
    expect(jobs).toContain('Last printed 4s ago');
    expect(jobs).toContain(runs.job_id);
    expect(page.at('donors').textContent).toContain(`Works on ${runs.job_id.slice(0, 8)} of ${fingerprint(project.id)}, running for 4s`);

    const result = sealed('result', { ...doneResult(donorA, runs), files: [], status: 'failed', reason: 'command_exit_nonzero', exit_code: 1 } as never, donorA);
    await donor.result(lease!.lease_id, result);
    const [ended] = (await w.state()).jobs.lately;
    expect(ended).toMatchObject({ state: 'failed', why: 'command exit nonzero', worker: fingerprint(donorA.id), back_bytes: result.payload.length });
    await page.refresh();
    expect(page.at('jobs').textContent).toContain('Command exit nonzero');
  });

  it('says of a worker what keeps it from a job, by its name', async () => {
    const w = await world({ projects: [project.id], donors: [donorA.id, donorB.id] });
    await w.donor(donorA).claim('a1', { ...OFFER, kinds: ['agent'] });
    w.submit(commandJob(project, keys));
    const why = async () => (await w.state()).jobs.shown[0]!.why;
    expect(await why()).toBe(`No worker can run it as things stand. Does not run this kind of job: ${fingerprint(donorA.id)}`);
    await w.donor(donorB).claim('b1', { ...OFFER, free_slots: 0 });
    expect(await why()).toBe(`Does not run this kind of job: ${fingerprint(donorA.id)} · busy: ${fingerprint(donorB.id)}`);
  });

  it('says which queens are connected, by their last call, and forgets it of one that is out', async () => {
    const w = await world({ projects: [project.id, donorA.id], donors: [donorA.id] });
    const seen = async () => (await w.state()).projects.map(({ seen_ms, online }) => ({ seen_ms, online }));
    const never = { seen_ms: null, online: false };
    expect(await seen()).toEqual([never, never]);
    // Heard as a worker, a key is not heard as the queen it is too.
    await w.donor(donorA).claim('a1', OFFER);
    const link = new HttpProjectLink({ url: w.url, key: project });
    for (let twice = 0; twice < 2; twice += 1) await link.workers();
    expect(await seen()).toEqual([{ seen_ms: T0, online: true }, never]);
    expect((await w.browser()).at('projects').textContent).toContain('connected');
    await w.clock.advanceAsync(DEFAULT_LEASE_MS + 1);
    expect(await seen()).toEqual([{ seen_ms: T0, online: false }, never]);
    expect((await w.browser()).at('projects').textContent).toContain('last heard 1m 0s ago');
    await w.change('block', 'project', project.id);
    await w.change('let_in', 'project', project.id);
    expect((await w.state()).projects.find((one) => one.key === project.id)).toMatchObject(never);
  });

  it('keeps a long list short until the rest is asked for', async () => {
    const w = await world({ projects: [project.id], donors: [] });
    const ids: string[] = [];
    for (let sent = 0; sent < 11; sent += 1) {
      ids.push(w.submit(commandJob(project, keys)).job_id);
      await w.clock.advanceAsync(1);
    }
    const page = await w.browser();
    const listed = () => ids.filter((id) => page.at('jobs').textContent.includes(id)).length;
    expect([listed(), page.at('all open').textContent]).toEqual([8, 'Show 3 more']);
    await page.at('all open').fire('click');
    expect([listed(), page.at('all open').textContent]).toEqual([11, 'Show fewer']);
    await page.at('all open').fire('click');
    expect(listed()).toBe(8);
  });

  it('shows a newcomer how to connect a queen and nothing else, and then what runs', async () => {
    const w = await world({ projects: [], donors: [] });
    const page = await w.browser();
    const hidden = () => ['start', 'now', 'here'].map((id) => page.at(id).hidden);
    expect(hidden()).toEqual([false, true, true]);
    expect([page.at('add-sender').hidden, page.at('lender-how').textContent]).toEqual([false, 'First add the queen it is to work for.']);
    await w.letIn('project', project.id, 'laptop');
    await page.refresh();
    expect(hidden()).toEqual([true, false, false]);
    expect(page.at('lender-how').textContent).toContain('laptop, run nectary invite worker <name>');
    await expect(w.donor(donorA).claim('a1', OFFER)).rejects.toEqual(refusal('forbidden'));
    await page.refresh();
    expect(page.at('knock').textContent).toContain('1 asks to come in');
  });

  it('leads nowhere else: no link, redirect nor frame, whatever it shows, and no way in to another page', async () => {
    const own = readFileSync(join(import.meta.dirname, '../../src/cli/node-page.html'), 'utf8');
    expect(own).not.toMatch(/<(a|i?frame|object|embed|base|form [^>]*action)\b|http-equiv|\bhref\b|\bsrc=|127\.0\.0\.1|localhost|http:\/\/|window\.open|location\s*=|location\.(href|assign|replace)|\baround\(|id="places"/);
    expect((own.match(/make\('(a|i?frame|form)'/g) ?? [])).toEqual([]);

    const w = await anyWorld({ projects: [project.id], donors: [donorA.id, donorB.id] });
    const page = pageServer(w.parts, TOKEN, new Tickets(w.clock, keys));
    const at = await page.listen();
    try {
      const authorization = `Bearer ${TOKEN}`;
      expect((await fetch(`${at}/places`, { headers: { authorization } })).status).toBe(404);
      expect((await fetch(`${at}/go`, { method: 'POST', headers: { authorization }, body: JSON.stringify({ to: 'queen', url: 'http://127.0.0.1:7077' }) })).status).toBe(404);
      const policy = (await fetch(at)).headers.get('content-security-policy')!;
      expect(policy).toContain("default-src 'none'");
      expect(policy).not.toContain('frame-src');
    } finally {
      await page.close();
    }

    const donor = w.donor(donorA);
    const job = w.node.jobs.submit(sealed('job', commandJob(project, keys), project));
    const { lease } = await donor.claim('a1', OFFER);
    await donor.result(lease!.lease_id, sealed('result', { ...doneResult(donorA, job), files: [] } as never, donorA));
    w.node.jobs.submit(sealed('job', commandJob(project, keys), project));
    await donor.claim('a2', OFFER);
    await expect(w.donor(newKeyPair(keys)).claim('c1', OFFER)).rejects.toEqual(refusal('forbidden'));
    const shown = await w.browser();
    shown.at('invite-name').value = 'laptop';
    await shown.at('invite').fire('submit');
    await shown.refresh();
    const drawn = ['jobs', 'donors', 'projects', 'waiting', 'made', 'invitations'].flatMap((id) => shown.at(id).all().slice(1));
    expect(drawn.length).toBeGreaterThan(20);
    expect(new Set(drawn.map((one) => one.tag))).toEqual(new Set(['div', 'span', 'button', 'p', 'code']));
    for (const one of drawn) expect(one).not.toHaveProperty('href');
    for (const one of drawn.filter(({ tag }) => tag === 'button')) await one.fire('click');
    expect(shown.gone()).toBeUndefined();
  });

  it('says once where the rest is done, by the commands that do it', () => {
    for (const command of ['nectary top', 'nectary jobs logs &lt;job&gt;', 'nectary jobs stop &lt;job&gt;']) expect(HTML.split(command)).toHaveLength(2);
    const seen = /<body>([\s\S]*)<script>/.exec(HTML)![1]!.replace(/<[^>]*>/g, ' ');
    expect(seen).not.toMatch(/\bdonors?\b|\bprojects?\b|lends? itself/i);
  });
});

describe('the file of the keys', () => {
  it('one its owner left half edited is not touched, and the page says why', async () => {
    const w = await world({ projects: [project.id], donors: [] });
    writeFileSync(w.file, '{"projects": [');
    await expect(w.change('let_in', 'donor', donorA.id)).rejects.toThrow('admitted.json');
    expect(readFileSync(w.file, 'utf8')).toBe('{"projects": [');
  });

  it('with the keys given as flags the page only shows', async () => {
    const w = await world({ projects: [project.id], donors: [donorA.id] }, { flags: true });
    await expect(w.change('block', 'donor', donorA.id)).rejects.toThrow('--admitted');
    const page = await w.browser();
    expect(page.at('notice').textContent).toContain('--admitted');
    expect(page.at('donors').all().filter((one) => one.tag === 'button')).toEqual([]);
  });
});

describe('the page in Spanish', () => {
  const inSpanish = () => new Browser(fetch, 'es-ES');

  it('says all of it in Spanish, with jobs, workers and queens, but for what others wrote', async () => {
    const w = await world({ projects: [project.id], donors: [donorA.id, donorB.id] });
    const donor = w.donor(donorA);
    const ended = w.submit(commandJob(project, keys, { attempts: 1 }));
    const first = await donor.claim('a1', OFFER);
    await donor.result(first.lease!.lease_id, sealed('result', { ...doneResult(donorA, ended), files: [], status: 'failed', reason: 'command_exit_nonzero', exit_code: 1 } as never, donorA));
    const job = w.submit(commandJob(project, keys));
    const { lease } = await donor.claim('a2', OFFER);
    await donor.heartbeat(lease!.lease_id, { counter: 1, progress: { phase: 'running' } });
    await w.donor(donorB).claim('b1', { ...OFFER, kinds: ['agent'], adapters: ['claude'], sandboxes: ['docker', 'host'] });
    await expect(w.donor(newKeyPair(keys)).claim('c1', OFFER)).rejects.toEqual(refusal('forbidden'));
    await w.clock.advanceAsync(4_000);
    w.submit(commandJob(project, keys));

    const page = await w.browser(inSpanish());
    expect(page.whole.lang).toBe('es');
    page.at('invite-name').value = 'laptop';
    await page.at('invite').fire('submit');
    await page.at('add-sender').fire('click');
    await page.at('add-lender').fire('click');
    await page.at(`block donor ${donorA.id}`).fire('click');
    const [a, b, q] = [donorA, donorB, project].map(({ id }) => fingerprint(id));
    expect(page.at('jobs-count').textContent).toBe('1 en marcha · 1 en cola');
    const jobs = page.at('jobs').textContent;
    expect(jobs).toContain('● en marcha');
    expect(jobs).toContain('Imprimió por última vez hace 4 s · ');
    expect(jobs).toContain(`Ocupado: ${a} · no ejecuta este tipo de job: ${b}`);
    expect(jobs).toContain('Acabados hace poco. En total: 1 fallido');
    expect(jobs).toContain('El comando acabó con error · ');
    expect(page.at('donors-count').textContent).toBe('2 de 2 conectados');
    expect(page.at('donors').textContent).toContain(`Trabaja en ${job.job_id.slice(0, 8)} de ${q}, en marcha desde hace 4 s`);
    expect(page.at('donors').textContent).toContain('1 hueco libre · ejecuta agente, claude · en docker o host · 8 CPU, 16,0 GB');
    expect(page.at('donors').textContent).toContain('Jobs fallidos (el comando acabó con error): 1');
    expect(page.at('donors').textContent).toContain('¿Bloquear ya?');
    expect(page.at('projects').textContent).toContain('sin noticias desde que arrancó el nodo, hace 4 s');
    expect(page.at('waiting').textContent).toContain('Lo ha pedido 1 vez, hace 4 s.');
    expect(page.at('knock').textContent).toBe('◌ 1 pide entrar: mira quién');
    expect(page.at('made').textContent).toContain('Pega esto en un terminal de laptop, Mac o Linux:');
    const seen = seenIn(page.whole);
    expect(seen.length).toBeGreaterThan(70);
    expect(englishIn(seen.filter((text) => text !== 'English'))).toEqual([]);
  });

  it('says why a job waits, in English the very sentence of the node', async () => {
    const w = await world({ projects: [project.id], donors: [donorA.id, donorB.id] });
    const why = async (language: string) => (await w.browser(new Browser(fetch, language))).at('jobs').textContent;
    const same = async () => expect(await why('en')).toContain((await w.state()).jobs.shown.at(-1)!.why!);
    w.submit(commandJob(project, keys));
    expect(await why('es')).toContain('Aún no ha llegado ningún worker de su queen');
    await same();
    for (const [index, key] of [donorA, donorB].entries()) await w.donor(key).claim(`k${index}`, { ...OFFER, kinds: ['agent'] });
    expect(await why('es')).toContain(`Tal como están las cosas, ningún worker puede ejecutarlo. No ejecutan este tipo de job: ${fingerprint(donorA.id)}, ${fingerprint(donorB.id)}`);
    await same();
    await w.donor(donorA).claim('a2', { ...OFFER, free_slots: 0 });
    expect(await why('es')).toContain(`Ocupado: ${fingerprint(donorA.id)}`);
    await same();
  });

  it('has the English words of every reason to wait that the node has', () => {
    const words = (text: string, shape: RegExp) => Object.fromEntries([...text.matchAll(shape)].map(([, name, said]) => [name, said]));
    const server = readFileSync(join(import.meta.dirname, '../../src/cli/node-page.ts'), 'utf8');
    const ofNode = words(/const WAITS[^{]*\{([\s\S]*?)\n\};/.exec(server)![1]!, /(\w+): '([^']+)'/g);
    const ofPage = words(HTML, /\bwait_(\w+): \{ en: '([^']+)'/g);
    expect(Object.keys(ofNode).length).toBeGreaterThan(10);
    expect(ofPage).toMatchObject(ofNode);
  });

  it('every count a key can have is said, and what the keys given as flags cannot do', async () => {
    const w = await world({ projects: [project.id], donors: [donorA.id] }, { flags: true });
    for (const what of ['rate_limited', 'too_large', 'quota_exceeded', 'hash_mismatch', 'bad_request', 'bad_signature', 'forbidden', 'session_signature', 'lease_ran_out', 'overran', 'failed secret_in_output', 'timeout wall_time', 'refused policy_image', 'failed']) w.node.conduct.count(donorA.id, what);
    const page = await w.browser(inSpanish());
    expect(page.at('notice').textContent).toBe('las claves admitidas se dieron como opciones del comando, y no cambian: arranca el nodo con --admitted <file> para cambiarlas desde aquí');
    expect(page.at('donors').textContent).toContain('Jobs sin tiempo para acabar (se pasó de su límite de tiempo): 1');
    expect(englishIn(seenIn(page.at('donors')))).toEqual([]);
  });

  it('is for any es-*, and another language is kept in that browser once it is chosen', async () => {
    const w = await world({ projects: [project.id], donors: [] });
    for (const [language, of] of [['es', 'es'], ['es-419', 'es'], ['ES-mx', 'es'], ['en-US', 'en'], ['fr', 'en'], ['est', 'en']] as const) expect((await w.browser(new Browser(fetch, language))).whole.lang, language).toBe(of);

    const browser = inSpanish();
    const page = await w.browser(browser);
    expect([page.at('language').textContent, page.at('language').lang, page.at('donors').textContent]).toEqual(['English', 'en', 'Aún ninguno. Los invita una queen: mira en Quién puede conectarse.']);
    await page.at('language').fire('click');
    expect(page.whole.lang).toBe('en');
    expect(page.at('language').textContent).toBe('Español');
    expect(page.at('donors').textContent).toBe('None yet. A queen invites them: see Who may connect.');
    expect(page.at('invite-name').placeholder).toBe('a name for it, such as laptop');
    const again = await w.browser(browser);
    expect([again.whole.lang, again.at('jobs').textContent]).toEqual(['en', 'Nothing runs or waits now.']);
    await again.at('language').fire('click');
    expect((await w.browser(browser)).whole.lang).toBe('es');
  });

  it('asks for a password in Spanish too, and the language can be changed before giving it', async () => {
    const w = await world({ projects: [], donors: [] }, { front: { told: null } });
    const page = await w.visit(inSpanish());
    expect(page.at('first').hidden).toBe(false);
    expect(seenIn(page.at('first'))).toContain('Este nodo es tuyo: ponle una contraseña');
    expect(page.at('first-hint').textContent).toContain('Cómo llaman a esta máquina las demás de tu red');
    expect(englishIn(seenIn(page.at('first')))).toEqual([]);
    await page.at('language').fire('click');
    expect(page.at('first-hint').textContent).toContain('What other machines call this one on your network');
    expect(page.at('first-address').placeholder).toContain('such as https://192.168.1.5');
  });
});
