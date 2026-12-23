// The page a node is run from: over real HTTP, on a virtual clock, by the calls the page makes and by the
// page itself.

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parseAdmitted } from '../../src/cli/admitted.ts';
import { readCode } from '../../src/cli/invitation.ts';
import { callPage, pageServer, stateLines, type NodeState } from '../../src/cli/node-page.ts';
import { HttpProjectLink } from '../../src/bridge/index.ts';
import { HttpNodeLink } from '../../src/donor/index.ts';
import { DEFAULT_LEASE_MS, MAX_WAITING, MemoryStore, Node, NodeServer, WAITING_MS, type Admitted, type KeyChange, type Offer, type PageServer } from '../../src/node/index.ts';
import { fingerprint, sha256Hex, type JobDraft, type KeyId } from '../../src/protocol/index.ts';
import { commandJob, doneResult, newKeyPair, SeededRandom, sealerFor, T0, VirtualClock, type TestKey } from '../../src/testkit/index.ts';
import { openPage } from './page-dom.ts';

const keys = new SeededRandom(8601);
const project = newKeyPair(keys);
const donorA = newKeyPair(keys);
const donorB = newKeyPair(keys);
const sealed = sealerFor(donorA, donorB);
const TOKEN = 't'.repeat(43);
const HTML = readFileSync(join(import.meta.dirname, '..', '..', 'src', 'cli', 'node-page.html'), 'utf8');
const OFFER: Offer = { kinds: ['command'], adapters: [], sandboxes: ['docker'], images: [], resources: { cpu: 8, memory_mb: 16_384 }, projects: [project.id], free_slots: 1 };

const open: Array<NodeServer | PageServer> = [];
const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((server) => server.close()));
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function world(admitted: Admitted, options: { flags?: true; maxCallsPerMinute?: number; publicUrl?: string } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'nectary-page-'));
  dirs.push(dir);
  const file = join(dir, 'admitted.json');
  writeFileSync(file, JSON.stringify(admitted));
  const store = new MemoryStore();
  const clock = new VirtualClock(T0);
  const node = new Node(store, clock, new SeededRandom(7));
  node.admit(admitted);
  const server = new NodeServer({ node, clock, random: new SeededRandom(8), admitted, ...(options.maxCallsPerMinute === undefined ? {} : { maxCallsPerMinute: options.maxCallsPerMinute }) });
  const url = await server.listen();
  let now = admitted;
  const said: string[] = [];
  const page = pageServer(
    {
      node,
      store,
      clock,
      url: options.publicUrl ?? url,
      admitted: () => now,
      file: options.flags === true ? null : file,
      takeUp: () => {
        now = parseAdmitted(readFileSync(file, 'utf8'));
        server.admit(now);
        node.admit(now);
      },
      say: (line) => said.push(line),
    },
    TOKEN,
  );
  const at = await page.listen();
  open.push(server, page);
  const access = { url: at, token: TOKEN };
  return {
    store,
    clock,
    node,
    url,
    at,
    file,
    said,
    listed: () => parseAdmitted(readFileSync(file, 'utf8')),
    state: async () => (await callPage(access)) as NodeState,
    change: (action: KeyChange['action'], role: KeyChange['role'], key: KeyId) => callPage(access, { action, role, key }),
    browser: () => openPage(HTML, `${at}/#${TOKEN}`),
    donor: (key: TestKey) => new HttpNodeLink({ url, key }),
    submit: (draft: JobDraft) => {
      const { job_id, sha256 } = node.jobs.submit(sealed('job', { ...draft, inputs: [] }, project));
      return { job_id, sha256 };
    },
  };
}

const refusal = (code: string) => expect.objectContaining({ code });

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
    expect(w.said).toEqual([expect.stringMatching(new RegExp(`let in from the page: donor .* ${donorA.id}`))]);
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
    expect(w.listed()).toEqual({ projects: [project.id], donors: [donorA.id] });
    expect(w.said).toHaveLength(2);
  });
});

describe('a project let in from the page', () => {
  it('can send work at once, and has the invitation for its donors, with the URL they reach the node at', async () => {
    const w = await world({ projects: [], donors: [] }, { publicUrl: 'https://node.example' });
    const link = new HttpProjectLink({ url: w.url, key: project });
    await expect(link.workers()).rejects.toEqual(refusal('forbidden'));
    expect((await w.state()).waiting).toEqual([expect.objectContaining({ key: project.id, role: 'project' })]);
    await w.change('let_in', 'project', project.id);
    expect(await link.workers()).toEqual([]);
    const [shown] = (await w.state()).projects;
    expect(readCode(shown!.invitation.replace('nectary join ', ''))).toEqual({ node: 'https://node.example', project: project.id });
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
    const page = pageServer({ node: w.node, store: w.store, clock: w.clock, url: w.url, admitted: w.listed, file: w.file, takeUp: () => undefined, say: () => undefined }, TOKEN);
    await expect(page.listen(0, '0.0.0.0')).rejects.toThrow('for this machine only');
  });
});

describe('text from others', () => {
  const EVIL = '<img src=x onerror=alert(1)>\u001b[2J';

  it('a donor that writes HTML in what it offers is shown as it wrote it, and the browser runs only the page itself', async () => {
    const w = await world({ projects: [project.id], donors: [donorA.id] });
    await w.donor(donorA).claim('a1', { ...OFFER, kinds: ['agent', 'command'], adapters: ['claude'], models: { claude: [EVIL] }, image_notes: EVIL });
    const donors = (await w.browser()).at('donors');
    expect(donors.textContent.split(EVIL)).toHaveLength(3);
    expect(new Set(donors.all().map((one) => one.tag))).toEqual(new Set(['div', 'i', 'button']));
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
    expect(state.jobs.shown).toEqual([{ job_id: job.job_id, project: project.id, of: fingerprint(project.id), state: 'running', since_ms: T0, stalled: false, summary: expect.any(String) }]);
    expect(JSON.stringify(state)).not.toContain('a line of output');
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
