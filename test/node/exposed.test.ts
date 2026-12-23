// The node as if anyone could reach it: what a caller with no session, or an admitted one that
// misbehaves, can cost it.

import { connect } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { HttpProjectLink } from '../../src/bridge/index.ts';
import { HttpNodeLink } from '../../src/donor/index.ts';
import {
  CHALLENGE_MS,
  isLoopback,
  MAX_AUTH_BYTES,
  MAX_SESSIONS_PER_KEY,
  MemoryStore,
  Node,
  NodeServer,
  type NodeOptions,
  type Offer,
  sessionInput,
  SqliteStore,
  type Store,
} from '../../src/node/index.ts';
import { NectaryError, seal, sha256Hex, toBase64Url, utf8 } from '../../src/protocol/index.ts';
import { commandJob, doneResult, newKeyPair, SeededRandom, T0, VirtualClock, sealerFor, type TestKey } from '../../src/testkit/index.ts';

const keys = new SeededRandom(3107);
const project = newKeyPair(keys);
const donor = newKeyPair(keys);
const sealed = sealerFor(donor);
const OFFER: Offer = { kinds: ['command'], adapters: [], sandboxes: ['docker'], images: [], resources: {}, projects: [project.id], free_slots: 1 };

const servers: NodeServer[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

async function setup(options: Partial<NodeOptions> = {}, store: Store = new MemoryStore(), limits: { maxCallsPerMinute?: number; maxCallsAtOnce?: number; bodyMs?: number; onProblem?: (text: string) => void } = {}) {
  const clock = new VirtualClock(T0);
  const node = new Node(store, clock, new SeededRandom(7), options);
  const server = new NodeServer({ node, clock, random: new SeededRandom(8), admitted: { projects: [project.id], donors: [donor.id] }, ...limits });
  servers.push(server);
  const url = await server.listen();
  return { store, clock, node, server, url, link: new HttpProjectLink({ url, key: project }), worker: new HttpNodeLink({ url, key: donor }) };
}

async function post(url: string, path: string, json: unknown): Promise<{ status: number; json: Record<string, unknown> }> {
  const response = await fetch(url + path, { method: 'POST', body: JSON.stringify(json) });
  return { status: response.status, json: (await response.json()) as Record<string, unknown> };
}

const challenge = async (url: string, key: TestKey) => (await post(url, '/v1/auth/challenge', { key: key.id, role: 'project' })).json.nonce as string;
const answer = (url: string, key: TestKey, nonce: string) =>
  post(url, '/v1/auth/session', { key: key.id, role: 'project', nonce, sig: toBase64Url(key.sign(sessionInput('project', nonce, new URL(url).origin))) });

/** The body that opens a session for a donor's key. */
const signIn = async (url: string, key: TestKey) => {
  const nonce = (await post(url, '/v1/auth/challenge', { key: key.id, role: 'donor' })).json.nonce as string;
  return { key: key.id, role: 'donor', nonce, sig: toBase64Url(key.sign(sessionInput('donor', nonce, new URL(url).origin))) };
};

const codeOf = async (promise: Promise<unknown>): Promise<string> =>
  promise.then(
    () => 'no error',
    (error: unknown) => (error instanceof NectaryError ? error.code : String(error)),
  );

describe('plain HTTP never leaves the machine', () => {
  it('a node with no certificate listens on loopback only', async () => {
    const { node, clock } = await setup();
    const open = new NodeServer({ node, clock, random: new SeededRandom(1), admitted: { projects: [], donors: [] } });
    await expect(open.listen(0, '0.0.0.0')).rejects.toThrow(/TLS certificate/);
    expect(['127.0.0.1', 'localhost', '::1', '[::1]'].every(isLoopback)).toBe(true);
    expect(['0.0.0.0', '192.168.1.5', '127.0.0.1.example.org', '::', '1270.0.0.1'].some(isLoopback)).toBe(false);
  });

  it('a donor or a bridge refuses to talk plain http to another machine', () => {
    for (const url of ['http://192.168.1.5:7070', 'http://node.example', 'http://127.0.0.1.node.example', 'ftp://127.0.0.1']) {
      expect(() => new HttpNodeLink({ url, key: donor })).toThrow(/https only/);
      expect(() => new HttpProjectLink({ url, key: project })).toThrow(/https only/);
    }
    expect(() => new HttpNodeLink({ url: 'https://node.example', key: donor })).not.toThrow();
  });
});

describe('a caller with no session', () => {
  it('gets nowhere with a challenge made up, altered, expired, or given to another key', async () => {
    const w = await setup();
    const nonce = await challenge(w.url, project);
    const [id, until, mark] = nonce.split('.');
    for (const bad of ['x', `${id}.${Number(until) + 1}.${mark}`, `${id}.${until}.${toBase64Url(new Uint8Array(32))}`, `${nonce}.x`]) {
      expect(await answer(w.url, project, bad)).toMatchObject({ status: 401 });
    }
    w.clock.advance(CHALLENGE_MS + 1);
    expect(await answer(w.url, project, nonce)).toMatchObject({ status: 401 });
    const other = await post(w.url, '/v1/auth/challenge', { key: donor.id, role: 'donor' });
    expect(await answer(w.url, project, other.json.nonce as string)).toMatchObject({ status: 401 });
  });

  it('is refused a body larger than a sign-in needs', async () => {
    const w = await setup();
    expect(await post(w.url, '/v1/auth/challenge', { key: project.id, role: 'project', pad: 'x'.repeat(MAX_AUTH_BYTES) })).toMatchObject({ status: 413 });
  });

  it('is cut off when it keeps sending', async () => {
    const w = await setup();
    const { hostname, port } = new URL(w.url);
    const socket = connect(Number(port), hostname);
    socket.on('error', () => undefined);
    const closed = new Promise<void>((resolve) => socket.on('close', () => resolve()));
    socket.write('POST /v1/auth/challenge HTTP/1.1\r\nhost: x\r\ncontent-length: 1000000000\r\n\r\n');
    const chunk = Buffer.alloc(64 * 1024, 120);
    let sent = 0;
    const more = (): void => {
      while (!socket.destroyed && sent < 1_000_000_000) {
        sent += chunk.length;
        if (!socket.write(chunk)) return void socket.once('drain', more);
      }
    };
    more();
    await closed;
    expect(sent).toBeLessThan(100_000_000);
  });

  it('is cut off when the body of a call it was refused comes a byte at a time, for ever', async () => {
    const w = await setup({}, undefined, { bodyMs: 200 });
    const { hostname, port } = new URL(w.url);
    const socket = connect(Number(port), hostname);
    socket.on('error', () => undefined);
    const closed = new Promise<'closed'>((resolve) => socket.on('close', () => resolve('closed')));
    socket.write(`PUT /v1/blobs/${'0'.repeat(64)} HTTP/1.1\r\nhost: x\r\ncontent-length: 1000000\r\n\r\n`);
    // Never silent for long: only the time the whole body takes can end it.
    const drip = setInterval(() => void (socket.destroyed || socket.write('x')), 20);
    const waited = new Promise<'still open'>((resolve) => setTimeout(() => resolve('still open'), 3_000));
    expect(await Promise.race([closed, waited])).toBe('closed');
    clearInterval(drip);
  });
});

/** What the node answers to these bytes, sent as they are. */
const raw = (url: string, text: string): Promise<string> =>
  new Promise((resolve, reject) => {
    const { hostname, port } = new URL(url);
    const socket = connect(Number(port), hostname, () => socket.write(text));
    let got = '';
    socket.on('data', (chunk) => (got += String(chunk)));
    socket.on('close', () => resolve(got));
    socket.on('error', reject);
  });

describe('a request for what is not a path of the node', () => {
  it.each(['//', 'http://[', '*', '//elsewhere/v1/workers'])('%s is the caller\'s mistake, not a fault of the node', async (asked) => {
    const said: string[] = [];
    const w = await setup({}, new MemoryStore(), { onProblem: (text) => said.push(text) });
    const answer = await raw(w.url, `GET ${asked} HTTP/1.1\r\nHost: node\r\nConnection: close\r\n\r\n`);
    expect(answer.split('\r\n')[0]).toBe('HTTP/1.1 400 Bad Request');
    expect(answer).toContain('"code":"bad_request"');
    expect(said).toEqual([]);
  });
});

describe('a fault inside the node', () => {
  const FAULT = 'SQLITE_IOERR: disk I/O error, /home/nectary/.nectary/node/node.db';

  it('is said to its operator, once however many calls meet it, and the caller learns nothing of it', async () => {
    const said: string[] = [];
    const w = await setup({}, new MemoryStore(), { onProblem: (text) => said.push(text) });
    const token = String((await answer(w.url, project, await challenge(w.url, project))).json.token);
    w.store.listDonors = () => {
      throw new Error(FAULT);
    };
    const ask = async () => {
      const response = await fetch(`${w.url}/v1/workers?x=\u001b[2J`, { headers: { authorization: `Bearer ${token}` } });
      return [response.status, await response.text()] as const;
    };
    const [status, body] = await ask();
    expect(status).toBe(500);
    expect(JSON.parse(body)).toMatchObject({ error: { code: 'internal', retryable: true, details: {} } });
    for (const word of ['SQLITE', 'nectary/', 'node.db']) expect(body).not.toContain(word);
    await ask();
    expect(said).toEqual([`a call failed, GET /v1/workers: ${FAULT}`]);
    // Still failing a minute later: said again, so that it is not taken for over.
    w.clock.advance(60_000);
    await ask();
    expect(said).toHaveLength(2);
  });

  it('what the caller wrote reaches the operator\'s screen as plain text, and cut', async () => {
    const said: string[] = [];
    const w = await setup({}, new MemoryStore(), { onProblem: (text) => said.push(text) });
    const token = String((await answer(w.url, project, await challenge(w.url, project))).json.token);
    w.store.getJob = () => {
      throw new Error(FAULT);
    };
    await fetch(`${w.url}/v1/jobs/${encodeURIComponent('\u001b[2J\n') + 'a'.repeat(500)}`, { headers: { authorization: `Bearer ${token}` } });
    expect(said).toHaveLength(1);
    expect(said[0]).toMatch(/^[\x20-\x7e]+$/);
    expect(said[0]!.length).toBeLessThan(200 + FAULT.length);
  });
});

describe('an admitted key', () => {
  it('keeps a bounded number of sessions: the oldest goes, and its client opens another by itself', async () => {
    const w = await setup();
    await w.link.workers();
    for (let i = 0; i < MAX_SESSIONS_PER_KEY; i += 1) await answer(w.url, project, await challenge(w.url, project));
    expect(w.link.session.opened).toBe(1);
    await w.link.workers();
    expect(w.link.session.opened).toBe(2);
  });

  it('makes so many calls a minute, then is told how long to wait; no other key pays for it', async () => {
    const w = await setup({}, undefined, { maxCallsPerMinute: 3 });
    for (let i = 0; i < 3; i += 1) await w.link.workers();
    w.clock.advance(20_000);
    const refused = await w.link.workers().catch((error: unknown) => error);
    expect(refused).toMatchObject({ code: 'rate_limited', retryAfterS: 40, retryable: true });
    expect((await w.worker.claim('c1', OFFER)).lease).toBeNull();
    w.clock.advance(40_000);
    await w.link.workers();
  });

  it('has so many calls under way at once and no more, and may again when one ends; no other key pays for it', async () => {
    const w = await setup({}, undefined, { maxCallsAtOnce: 2 });
    await w.link.workers();
    const waits = [w.link.events(0, 20_000), w.link.events(0, 20_000)];
    for (let tries = 0; w.server.parked < 2 && tries < 200; tries += 1) await new Promise((resolve) => setTimeout(resolve, 5));
    expect(w.server.parked).toBe(2);
    expect(await w.link.workers().catch((error: unknown) => error)).toMatchObject({ code: 'rate_limited', retryable: true });
    expect((await w.worker.claim('c1', OFFER)).lease).toBeNull();
    w.clock.advance(20_000);
    await Promise.all(waits);
    await w.link.workers();
  });

  it('a body of more values than any call needs is refused before anything looks into it', async () => {
    const w = await setup();
    const token = String((await post(w.url, '/v1/auth/session', await signIn(w.url, donor))).json.token);
    const claim = async (offer: unknown) => {
      const began = performance.now();
      const response = await fetch(`${w.url}/v1/claims`, { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({ claim_id: 'c1', offer }) });
      return { status: response.status, text: await response.text(), ms: performance.now() - began };
    };
    for (const offer of [
      { ...OFFER, holding: Array<string>(250_000).fill('x') },
      { ...OFFER, resources: { gpus: Array<object>(330_000).fill({}) } },
      { ...OFFER, agent_tools: Object.fromEntries(Array.from({ length: 300 }, (_, n) => [`k${n}`, Array<number>(1_000).fill(0)])) },
    ]) {
      const refused = await claim(offer);
      expect([refused.status, refused.text.length < 300, refused.text.includes('values')]).toEqual([400, true, true]);
    }
    // As long as an honest one gets: every list full.
    const full = { ...OFFER, images: Array.from({ length: 1024 }, (_, n) => `image-${n}`), egress: Array.from({ length: 1024 }, (_, n) => `host${n}.example`), holding: Array<string>(64).fill('a'.repeat(32)) };
    expect((await claim(full)).status).toBe(200);
  });

  it('a path that is not written as a URL is answered bad_request', async () => {
    const w = await setup();
    await w.link.workers();
    const token = await answer(w.url, project, await challenge(w.url, project));
    const response = await fetch(`${w.url}/v1/blobs/%zz`, { headers: { authorization: `Bearer ${String(token.json.token)}` } });
    expect([response.status, ((await response.json()) as { error: { code: string } }).error.code]).toEqual([400, 'bad_request']);
  });

  it('starts no more jobs at once than the node takes, and may again when one ends', async () => {
    const w = await setup({ maxOpenJobs: 2 });
    const drafts = [0, 1, 2].map(() => commandJob(project, keys));
    const [first, second, third] = drafts.map((draft) => sealed('job', draft, project));
    await w.link.submit(first!);
    await w.link.submit(second!);
    expect(await codeOf(w.link.submit(third!))).toBe('quota_exceeded');
    // A repeat of one already taken is not a new job.
    await w.link.submit(first!);
    await w.link.cancel(seal('cancel', { project: project.id, job_id: drafts[0]!.job_id }, project));
    await w.link.submit(third!);
  });
});

describe('the jobs a project leaves behind', () => {
  it('are so many and no more, finished ones too, and room comes back when the node deletes them', async () => {
    const w = await setup({ maxOpenJobs: 2, maxKeptJobs: 3, retentionMs: 1_000 });
    const start = async () => {
      const draft = commandJob(project, keys);
      await w.link.submit(sealed('job', draft, project));
      return draft.job_id;
    };
    const ids: string[] = [];
    for (let n = 0; n < 3; n++) {
      ids.push(await start());
      await w.link.cancel(seal('cancel', { project: project.id, job_id: ids[n]! }, project));
    }
    expect(await codeOf(start())).toBe('quota_exceeded');
    // Closing is not enough: the record stays until the node's retention has passed.
    for (const id of ids) await w.link.close(id);
    expect(await codeOf(start())).toBe('quota_exceeded');
    w.clock.advance(2_000);
    expect(w.node.prune()).toBe(3);
    await start();
  });
});

const bytesOf = (size: number, fill: number) => new Uint8Array(size).fill(fill);

describe.each([
  ['memory', () => new MemoryStore()],
  ['sqlite', () => new SqliteStore(':memory:')],
])('what a project keeps on the node (%s store)', (_name, make) => {
  it('is bounded; a repeat costs nothing, and results still fit when the project filled its part', async () => {
    const w = await setup({ maxProjectBytes: 100 }, make());
    const [a, b, c] = [bytesOf(60, 1), bytesOf(60, 2), bytesOf(90, 3)];
    await w.link.putBlob(sha256Hex(a), a);
    await w.link.putBlob(sha256Hex(a), a);
    expect(await codeOf(w.link.putBlob(sha256Hex(b), b))).toBe('quota_exceeded');
    await w.link.submit(sealed('job', commandJob(project, keys), project));
    expect((await w.worker.claim('c1', OFFER)).lease).not.toBeNull();
    await w.worker.putBlob(project.id, sha256Hex(b), b);
    expect(await codeOf(w.worker.putBlob(project.id, sha256Hex(c), c))).toBe('quota_exceeded');
    expect(w.store.blobBytes(project.id)).toBe(120);
  });

  it('all the projects together are bounded too, with room left for results; closing makes room, and a repeat costs nothing', async () => {
    const w = await setup({ maxNodeBytes: 100 }, make());
    const [a, b, c, d] = [bytesOf(40, 1), bytesOf(35, 2), bytesOf(1, 3), bytesOf(26, 4)];
    await w.link.putBlob(sha256Hex(a), a);
    // Of another project: it counts for the room of the node, and for nothing of this one.
    w.store.putBlob('ed25519:other', sha256Hex(b), b);
    await w.link.putBlob(sha256Hex(a), a);
    expect(w.node.jobs.room()).toEqual({ bytes: 75, max_bytes: 100 });
    await expect(w.link.putBlob(sha256Hex(c), c)).rejects.toMatchObject({ code: 'quota_exceeded', message: expect.not.stringMatching(/\d/) });
    await w.link.submit(sealed('job', commandJob(project, keys), project));
    expect((await w.worker.claim('c1', OFFER)).lease).not.toBeNull();
    expect(await codeOf(w.worker.putBlob(project.id, sha256Hex(d), d))).toBe('quota_exceeded');
    await w.worker.putBlob(project.id, sha256Hex(d.subarray(1)), d.subarray(1));
    expect(w.node.jobs.room().bytes).toBe(100);
    w.store.deleteBlob('ed25519:other', sha256Hex(b));
    await w.link.putBlob(sha256Hex(c), c);
    expect(w.node.jobs.room().bytes).toBe(66);
  });

  it('uploads of several projects at once do not pass the room of the node together', async () => {
    const w = await setup({ maxNodeBytes: 100 }, make());
    const [a, b] = [bytesOf(40, 1), bytesOf(40, 2)];
    const first = w.node.jobs.receiveBlob(project.id, sha256Hex(a));
    const second = w.node.jobs.receiveBlob('ed25519:other', sha256Hex(b));
    first.write(a);
    expect(() => second.write(b)).toThrow(expect.objectContaining({ code: 'quota_exceeded' }));
    second.drop();
    first.finish();
    expect(w.node.jobs.room().bytes).toBe(40);
  });

  it('nothing is stored and nobody pays for bytes sent under the name of a blob that is there, by the project or by a donor', async () => {
    const w = await setup({ maxProjectBytes: 100 }, make());
    const [a, b] = [bytesOf(60, 1), bytesOf(30, 2)];
    await w.link.putBlob(sha256Hex(a), a);
    await w.link.submit(sealed('job', commandJob(project, keys), project));
    expect((await w.worker.claim('c1', OFFER)).lease).not.toBeNull();
    const mine = w.node.jobs.receiveBlob(project.id, sha256Hex(a));
    const theirs = w.node.leases.receiveBlob(donor.id, project.id, sha256Hex(a));
    // As long as the blob, with other bytes: not known to be wrong until the end, and it costs nothing meanwhile.
    mine.write(bytesOf(60, 7));
    theirs.write(bytesOf(60, 8));
    await w.link.putBlob(sha256Hex(b), b);
    // One byte more than the blob has cannot be the blob.
    expect(() => mine.write(bytesOf(1, 7))).toThrow(expect.objectContaining({ code: 'hash_mismatch' }));
    expect(() => theirs.finish()).toThrow(expect.objectContaining({ code: 'hash_mismatch' }));
    mine.drop();
    expect(w.store.blobBytes(project.id)).toBe(90);
    expect(w.store.listUploads(project.id)).toEqual([]);
    // The blob itself, sent again, is still a repeat that changes nothing.
    await w.worker.putBlob(project.id, sha256Hex(a), a);
    await w.link.putBlob(sha256Hex(a), a);
    expect(w.store.blobBytes(project.id)).toBe(90);
  });

  it('a donor\'s uploads under way count together against what its jobs may bring back, and never against the project\'s own part', async () => {
    const w = await setup({ maxProjectBytes: 100 }, make());
    await w.link.submit(sealed('job', commandJob(project, keys, { needs: { max_out_bytes: 80 } }), project));
    expect((await w.worker.claim('c1', OFFER)).lease).not.toBeNull();
    const [x, y, input] = [bytesOf(50, 1), bytesOf(50, 2), bytesOf(90, 3)];
    const first = w.node.leases.receiveBlob(donor.id, project.id, sha256Hex(x));
    const second = w.node.leases.receiveBlob(donor.id, project.id, sha256Hex(y));
    first.write(x);
    expect(() => second.write(y)).toThrow(expect.objectContaining({ code: 'quota_exceeded' }));
    second.drop();
    // With the donor's 50 bytes still on their way, the project has all of its own 100.
    await w.link.putBlob(sha256Hex(input), input);
    first.finish();
    expect(w.store.blobBytes(project.id)).toBe(140);
  });

  it('a donor stores no more than its jobs may bring back, and what no result names is not the project\'s to pay', async () => {
    const w = await setup({ maxProjectBytes: 100 }, make());
    const draft = commandJob(project, keys, { needs: { max_out_bytes: 80 } });
    const { sha256 } = await w.link.submit(sealed('job', draft, project));
    const { lease } = await w.worker.claim('c1', OFFER);
    const [junk, more, input] = [bytesOf(70, 1), bytesOf(20, 2), bytesOf(90, 3)];
    await w.worker.putBlob(project.id, sha256Hex(junk), junk);
    await w.worker.putBlob(project.id, sha256Hex(junk), junk);
    expect(await codeOf(w.worker.putBlob(project.id, sha256Hex(more), more))).toBe('quota_exceeded');
    await w.link.putBlob(sha256Hex(input), input);

    // Once a result names it, it is the project's, and the donor's part is free for its next job.
    const files = [{ name: 'a', size: junk.length, sha256: sha256Hex(junk) }];
    await w.worker.result(lease!.lease_id, sealed('result', doneResult(donor, { job_id: draft.job_id, sha256 }, { files }), donor));
    expect(w.store.listUploads(project.id)).toEqual([]);
    expect(await codeOf(w.link.putBlob(sha256Hex(more), more))).toBe('quota_exceeded');
    await w.link.submit(sealed('job', commandJob(project, keys, { needs: { max_out_bytes: 80 } }), project));
    await w.worker.claim('c2', OFFER);
    await w.worker.putBlob(project.id, sha256Hex(more), more);
    expect(w.store.listUploads(project.id, donor.id)).toEqual([{ sha256: sha256Hex(more), size: 20 }]);
  });

  it('takes the files of a late result, and drops what a donor left for a result that never came', async () => {
    const w = await setup({}, make());
    const draft = commandJob(project, keys, { attempts: 1, needs: { max_out_bytes: 80 } });
    const { sha256 } = await w.link.submit(sealed('job', draft, project));
    const { lease } = await w.worker.claim('c1', OFFER);
    w.clock.advance(120_000);
    expect(w.node.jobs.status(project.id, draft.job_id).state).toBe('lost');
    const [late, junk] = [bytesOf(70, 1), bytesOf(75, 2)];
    await w.worker.putBlob(project.id, sha256Hex(late), late);
    const files = [{ name: 'a', size: late.length, sha256: sha256Hex(late) }];
    expect(await w.worker.result(lease!.lease_id, sealed('result', doneResult(donor, { job_id: draft.job_id, sha256 }, { files }), donor))).toMatchObject({ late: true });

    const second = commandJob(project, keys, { needs: { max_out_bytes: 80 } });
    await w.link.submit(sealed('job', second, project));
    await w.worker.claim('c2', OFFER);
    await w.worker.putBlob(project.id, sha256Hex(junk), junk);
    await w.link.cancel(seal('cancel', { project: project.id, job_id: second.job_id }, project));
    await w.link.submit(sealed('job', commandJob(project, keys, { needs: { max_out_bytes: 80 } }), project));
    expect((await w.worker.claim('c3', OFFER)).lease).not.toBeNull();
    expect(w.store.listUploads(project.id)).toEqual([]);
    expect(w.store.blobBytes(project.id)).toBe(70);
  });

  it('a blob a donor stored first is the project\'s once a job names it', async () => {
    const w = await setup({}, make());
    await w.link.submit(sealed('job', commandJob(project, keys, { needs: { max_out_bytes: 80 } }), project));
    await w.worker.claim('c1', OFFER);
    const bytes = bytesOf(70, 1);
    await w.worker.putBlob(project.id, sha256Hex(bytes), bytes);
    const inputs = [{ kind: 'blob' as const, sha256: sha256Hex(bytes), size: 70, path: 'in' }];
    await w.link.submit(sealed('job', commandJob(project, keys, { inputs }), project));
    expect(w.store.listUploads(project.id)).toEqual([]);
  });

  it('loses the blobs no job names after two passes, and never one a job names', async () => {
    const w = await setup({}, make());
    const [named, orphan] = [utf8('named'), utf8('orphan')];
    for (const bytes of [named, orphan]) await w.link.putBlob(sha256Hex(bytes), bytes);
    const inputs = [{ kind: 'blob' as const, sha256: sha256Hex(named), size: named.length, path: 'in.txt' }];
    await w.link.submit(sealed('job', commandJob(project, keys, { inputs }), project));
    w.node.prune();
    expect(w.store.listBlobs()).toHaveLength(2);
    w.node.prune();
    expect(w.store.listBlobs()).toEqual([{ project: project.id, sha256: sha256Hex(named) }]);
  });
});
