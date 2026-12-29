import { createServer, request, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { HttpQueenLink } from '../../src/bridge/index.ts';
import { HttpNodeLink, HttpSession, MAX_REPLY_JSON_BYTES, NoReply } from '../../src/worker/index.ts';
import { gather, MemoryStore, Node, NodeServer, sessionInput, type Offer } from '../../src/node/index.ts';
import {
  ALL_ERROR_CODES,
  ERROR_CODES,
  NectaryError,
  seal,
  sha256Hex,
  toBase64Url,
  utf8,
  type ErrorCode,
} from '../../src/protocol/index.ts';
import { agentJob, doneResult, newKeyPair, NOTES, SeededRandom, T0, VirtualClock, sealerFor, type TestKey } from '../../src/testkit/index.ts';

const keys = new SeededRandom(1207);
const queenA = newKeyPair(keys);
const queenB = newKeyPair(keys);
const workerA = newKeyPair(keys);
const workerB = newKeyPair(keys);
const stranger = newKeyPair(keys);
const sealed = sealerFor(workerA, workerB);

const outBytes = utf8('summary\n');
const outFile = { name: 'summary.md', size: outBytes.length, sha256: sha256Hex(outBytes) };

const OFFER: Offer = {
  kinds: ['agent', 'command'],
  adapters: ['fake'],
  sandboxes: ['docker'],
  images: [],
  resources: {},
  queens: [queenA.id, queenB.id],
  free_slots: 1,
};

const servers: NodeServer[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

async function setup(node?: Node, sessionMs?: number) {
  const store = new MemoryStore();
  const clock = new VirtualClock(T0);
  const real = node ?? new Node(store, clock, new SeededRandom(7));
  const server = new NodeServer({
    node: real,
    clock,
    random: new SeededRandom(8),
    admitted: { queens: [queenA.id, queenB.id], workers: [workerA.id, workerB.id] },
    ...(sessionMs === undefined ? {} : { sessionMs }),
  });
  servers.push(server);
  const url = await server.listen();
  const queen = (key: TestKey = queenA) => new HttpQueenLink({ url, key });
  const worker = (key: TestKey = workerA) => new HttpNodeLink({ url, key });
  return { store, clock, node: real, server, url, queen, worker };
}

async function raw(url: string, method: string, path: string, options: { token?: string; json?: unknown; bytes?: Uint8Array } = {}) {
  const headers: Record<string, string> = {};
  if (options.token !== undefined) headers.authorization = `Bearer ${options.token}`;
  const body = options.json !== undefined ? JSON.stringify(options.json) : options.bytes;
  const response = await fetch(url + path, { method, headers, body: body as BodyInit | undefined });
  const text = await response.text();
  let json: unknown = undefined;
  try {
    json = JSON.parse(text);
  } catch {
    // not JSON
  }
  return { status: response.status, json: json as { error?: { code: string } } & Record<string, unknown> };
}

async function tokenFor(url: string, key: TestKey, role: 'queen' | 'worker'): Promise<string> {
  const { json } = await raw(url, 'POST', '/v1/auth/challenge', { json: { key: key.id, role } });
  const nonce = json.nonce as string;
  const sig = toBase64Url(key.sign(sessionInput(role, nonce, new URL(url).origin)));
  const session = await raw(url, 'POST', '/v1/auth/session', { json: { key: key.id, role, nonce, sig } });
  return session.json.token as string;
}

async function codeOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof NectaryError) return error.code;
    if (error instanceof NoReply) return 'no_reply';
    throw error;
  }
  throw new Error('expected a rejection');
}

/** A submitted job held by worker A through HTTP, with its upload ready. */
async function heldJob(w: Awaited<ReturnType<typeof setup>>) {
  const queen = w.queen();
  await queen.putBlob(NOTES.sha256, NOTES.bytes);
  const draft = agentJob(queenA, keys);
  const { sha256 } = await queen.submit(sealed('job', draft, queenA));
  const worker = w.worker();
  const reply = await worker.claim('c1', OFFER);
  return { queen, worker, job: { job_id: draft.job_id, sha256 }, lease: reply.lease! };
}

describe('node over HTTP: the queen side', () => {
  it('submits, reads status, events, workers and blobs, as the node in process would answer', async () => {
    const w = await setup();
    const link = w.queen();
    await link.putBlob(NOTES.sha256, NOTES.bytes);
    const draft = agentJob(queenA, keys);
    const envelope = sealed('job', draft, queenA);
    const answer = await link.submit(envelope);
    expect(answer).toEqual(w.node.jobs.submit(envelope));
    expect(await link.status(draft.job_id)).toEqual(w.node.jobs.status(queenA.id, draft.job_id));
    expect(await link.events(0, 0)).toEqual([expect.objectContaining({ cursor: 1, kind: 'submitted', job_id: draft.job_id })]);
    expect(await link.results(draft.job_id)).toEqual([]);
    expect(await link.workers()).toEqual([]);
    expect(await gather(await link.getBlob(NOTES.sha256))).toEqual(NOTES.bytes);
    await link.cancel(seal('cancel', { job_id: draft.job_id, queen: queenA.id, reason: 'done here' }, queenA));
    expect(await link.close(draft.job_id)).toEqual({ job_id: draft.job_id, state: 'closed' });
  });

  it('answers a submit sent twice with the same answer, and keeps one job', async () => {
    const w = await setup();
    const link = w.queen();
    await link.putBlob(NOTES.sha256, NOTES.bytes);
    const envelope = sealed('job', agentJob(queenA, keys), queenA);
    expect(await link.submit(envelope)).toEqual(await link.submit(envelope));
    expect(w.store.listJobs(queenA.id)).toHaveLength(1);
  });

  it('holds a long poll until an event is committed, and counts it as parked meanwhile', async () => {
    const w = await setup();
    const link = w.queen();
    await link.putBlob(NOTES.sha256, NOTES.bytes);
    const polling = link.events(0, 20_000);
    while (w.server.parked === 0) await new Promise((resolve) => setImmediate(resolve));
    const draft = agentJob(queenA, keys);
    w.node.jobs.submit(sealed('job', draft, queenA));
    expect(await polling).toEqual([expect.objectContaining({ kind: 'submitted', job_id: draft.job_id })]);
    expect(w.server.parked).toBe(0);
  });

  it('ends a long poll with no events once its wait has passed on the node clock', async () => {
    const w = await setup();
    const polling = w.queen().events(0, 20_000);
    while (w.server.parked === 0) await new Promise((resolve) => setImmediate(resolve));
    w.clock.advance(20_000);
    expect(await polling).toEqual([]);
  });

  it('refuses an envelope signed by another queen than the session, with forbidden', async () => {
    const w = await setup();
    const envelope = sealed('job', agentJob(queenB, keys, { inputs: [] }), queenB);
    expect(await codeOf(w.queen(queenA).submit(envelope))).toBe('forbidden');
    expect(w.store.listJobs(queenB.id)).toEqual([]);
  });

  it('refuses a follow-up whose job is not the one in the path, with bad_request', async () => {
    const w = await setup();
    const token = await tokenFor(w.url, queenA, 'queen');
    const followup = sealed(
      'followup',
      { job_id: 'a'.repeat(32), queen: queenA.id, seq: 1, prev_result: 'b'.repeat(64), instructions: 'x', expires_at_ms: T0 + 60_000 },
      queenA,
    );
    const reply = await raw(w.url, 'POST', `/v1/jobs/${'c'.repeat(32)}/followups`, { token, json: followup });
    expect([reply.status, reply.json.error?.code]).toEqual([400, 'bad_request']);
  });

  it('answers a blob whose bytes are not its hash with hash_mismatch, and stores nothing', async () => {
    const w = await setup();
    expect(await codeOf(w.queen().putBlob(NOTES.sha256, utf8('other')))).toBe('hash_mismatch');
    expect(w.store.getBlob(queenA.id, NOTES.sha256)).toBeNull();
  });
});

describe('node over HTTP: the worker side', () => {
  it('claims, beats, uploads and hands in a result; a repeat of each gets the same answer', async () => {
    const w = await setup();
    const { worker, job, lease } = await heldJob(w);
    expect((await worker.claim('c1', OFFER)).lease).toEqual(lease);
    const beat = { counter: 1, progress: { phase: 'running' as const } };
    expect(await worker.heartbeat(lease.lease_id, beat)).toEqual(await worker.heartbeat(lease.lease_id, beat));
    await worker.putBlob(queenA.id, outFile.sha256, outBytes);
    await worker.putBlob(queenA.id, outFile.sha256, outBytes);
    const result = sealed('result', doneResult(workerA, job, { files: [outFile] }), workerA);
    const answer = await worker.result(lease.lease_id, result);
    expect(await worker.result(lease.lease_id, result)).toEqual(answer);
    expect(w.store.getJob(queenA.id, job.job_id)?.state).toBe('done');
  });

  it('lets a worker read a blob of a queen it holds a lease for, and no other worker', async () => {
    const w = await setup();
    await heldJob(w);
    const token = await tokenFor(w.url, workerA, 'worker');
    const path = `/v1/blobs/${NOTES.sha256}?queen=${encodeURIComponent(queenA.id)}`;
    const reply = await fetch(w.url + path, { headers: { authorization: `Bearer ${token}` } });
    expect(new Uint8Array(await reply.arrayBuffer())).toEqual(NOTES.bytes);
    const other = await raw(w.url, 'GET', path, { token: await tokenFor(w.url, workerB, 'worker') });
    expect([other.status, other.json.error?.code]).toEqual([403, 'forbidden']);
  });

  it('has no blob for a worker but the inputs of its own jobs: not another worker\'s result', async () => {
    const w = await setup();
    const { worker, queen } = await heldJob(w);
    await worker.putBlob(queenA.id, outFile.sha256, outBytes);
    const input = utf8('input of the other job');
    await queen.putBlob(sha256Hex(input), input);
    const inputs = [{ kind: 'blob' as const, sha256: sha256Hex(input), size: input.length, path: 'i' }];
    await queen.submit(sealed('job', agentJob(queenA, keys, { inputs }), queenA));
    const other = w.worker(workerB);
    expect((await other.claim('c2', OFFER)).lease).not.toBeNull();
    expect(await gather(await other.getBlob(queenA.id, sha256Hex(input)))).toEqual(input);
    expect(await codeOf(other.getBlob(queenA.id, outFile.sha256))).toBe('not_found');
    expect(await codeOf(other.getBlob(queenA.id, NOTES.sha256))).toBe('not_found');
  });

  it('refuses a worker upload into a queen it never held a lease for, with forbidden', async () => {
    const w = await setup();
    await heldJob(w);
    expect(await codeOf(w.worker(workerB).putBlob(queenA.id, outFile.sha256, outBytes))).toBe('forbidden');
    expect(await codeOf(w.worker(workerA).putBlob(queenB.id, outFile.sha256, outBytes))).toBe('forbidden');
  });
});

describe('node over HTTP: sessions', () => {
  it('answers a call without a session with unauthenticated (401)', async () => {
    const w = await setup();
    const reply = await raw(w.url, 'GET', '/v1/workers');
    expect([reply.status, reply.json.error?.code]).toEqual([401, 'unauthenticated']);
  });

  it('keeps a worker token off queen routes and a queen token off worker routes, with forbidden', async () => {
    const w = await setup();
    const workerToken = await tokenFor(w.url, workerA, 'worker');
    const queenToken = await tokenFor(w.url, queenA, 'queen');
    for (const [method, path] of [
      ['GET', '/v1/workers'],
      ['GET', `/v1/jobs/${'a'.repeat(32)}`],
      ['POST', '/v1/jobs'],
      ['GET', '/v1/events?cursor=0&wait_s=0'],
    ] as const) {
      const reply = await raw(w.url, method, path, { token: workerToken, json: method === 'POST' ? {} : undefined });
      expect([path, reply.status, reply.json.error?.code]).toEqual([path, 403, 'forbidden']);
    }
    const claim = await raw(w.url, 'POST', '/v1/claims', { token: queenToken, json: { claim_id: 'c1', offer: OFFER } });
    expect([claim.status, claim.json.error?.code]).toEqual([403, 'forbidden']);
  });

  it('opens no session for a key that is not admitted, or not in that role', async () => {
    const w = await setup();
    expect(await codeOf(new HttpSession({ url: w.url, key: stranger, role: 'queen' }).call({ method: 'GET', path: '/v1/workers' }))).toBe('forbidden');
    expect(await codeOf(new HttpSession({ url: w.url, key: workerA, role: 'queen' }).call({ method: 'GET', path: '/v1/workers' }))).toBe('forbidden');
  });

  it('answers a session call sent twice with the same token, and a challenge asked twice with two usable nonces', async () => {
    const w = await setup();
    const ask = () => raw(w.url, 'POST', '/v1/auth/challenge', { json: { key: queenA.id, role: 'queen' } });
    const [first, second] = [(await ask()).json.nonce as string, (await ask()).json.nonce as string];
    expect(first).not.toBe(second);
    const open = (nonce: string) =>
      raw(w.url, 'POST', '/v1/auth/session', {
        json: { key: queenA.id, role: 'queen', nonce, sig: toBase64Url(queenA.sign(sessionInput('queen', nonce, new URL(w.url).origin))) },
      });
    const once = await open(first);
    expect((await open(first)).json).toEqual(once.json);
    expect((await open(second)).status).toBe(200);
    expect((await raw(w.url, 'GET', '/v1/workers', { token: once.json.token as string })).status).toBe(200);
  });

  it('refuses a challenge signed by another key, with bad_signature', async () => {
    const w = await setup();
    const { json } = await raw(w.url, 'POST', '/v1/auth/challenge', { json: { key: queenA.id, role: 'queen' } });
    const nonce = json.nonce as string;
    const reply = await raw(w.url, 'POST', '/v1/auth/session', {
      json: { key: queenA.id, role: 'queen', nonce, sig: toBase64Url(queenB.sign(sessionInput('queen', nonce, new URL(w.url).origin))) },
    });
    expect([reply.status, reply.json.error?.code]).toEqual([400, 'bad_signature']);
  });

  it.each(['project', 'donor'])('tells one that asks in as a %s that its Nectary is older and must be updated, however often', async (role) => {
    const w = await setup();
    for (let time = 0; time < 2; time += 1) {
      const asked = await raw(w.url, 'POST', '/v1/auth/challenge', { json: { key: queenA.id, role } });
      const opened = await raw(w.url, 'POST', '/v1/auth/session', { json: { key: queenA.id, role, nonce: 'n', sig: 's' } });
      for (const { status, json } of [asked, opened]) {
        expect(status).toBe(400);
        expect(json.error).toMatchObject({ code: 'unsupported_version', message: 'the Nectary that calls is older than this node and must be updated' });
      }
    }
  });

  it('refuses a signature made for the other role, with bad_signature', async () => {
    const w = await setup();
    const { json } = await raw(w.url, 'POST', '/v1/auth/challenge', { json: { key: queenA.id, role: 'queen' } });
    const nonce = json.nonce as string;
    const reply = await raw(w.url, 'POST', '/v1/auth/session', {
      json: { key: queenA.id, role: 'queen', nonce, sig: toBase64Url(queenA.sign(sessionInput('worker', nonce, new URL(w.url).origin))) },
    });
    expect(reply.json.error?.code).toBe('bad_signature');
  });

  it('refuses a signature made for another node, whatever the request says: a node cannot pass on a challenge as its own', async () => {
    const [victim, hostile] = [await setup(), await setup()];
    // The hostile node hands the victim's challenge to the client, which signs in to the hostile one.
    const { json } = await raw(victim.url, 'POST', '/v1/auth/challenge', { json: { key: queenA.id, role: 'queen' } });
    const nonce = json.nonce as string;
    const sig = toBase64Url(queenA.sign(sessionInput('queen', nonce, new URL(hostile.url).origin)));
    const body = JSON.stringify({ key: queenA.id, role: 'queen', nonce, sig });
    const reply = await new Promise<number>((resolve, reject) => {
      const req = request(`${victim.url}/v1/auth/session`, { method: 'POST', headers: { host: new URL(hostile.url).host } }, (res) => {
        res.resume();
        resolve(res.statusCode!);
      });
      req.on('error', reject);
      req.end(body);
    });
    expect(reply).toBe(ERROR_CODES.bad_signature.http);
    const own = toBase64Url(queenA.sign(sessionInput('queen', nonce, new URL(victim.url).origin)));
    expect((await raw(victim.url, 'POST', '/v1/auth/session', { json: { key: queenA.id, role: 'queen', nonce, sig: own } })).status).toBe(200);
  });

  it('is reached by any name of this machine, and by another address only once told of it', async () => {
    const w = await setup();
    const { port } = new URL(w.url);
    await new HttpQueenLink({ url: `http://localhost:${port}`, key: queenA }).workers();
    // A proxy in front: the client knows the node by the proxy's address.
    const behind = new HttpQueenLink({ url: 'https://node.example/', key: queenA, fetch: (url, init) => fetch(url.replace('https://node.example', w.url), init) });
    expect(await codeOf(behind.workers())).toBe('bad_signature');
    w.server.answersAt('https://node.example');
    expect(await behind.workers()).toEqual([]);
  });

  it('opens a new session by itself once the old one ran out: the caller never sees unauthenticated', async () => {
    const w = await setup(undefined, 30_000);
    const { worker, lease } = await heldJob(w);
    expect(worker.session.opened).toBe(1);
    w.clock.advance(30_000);
    await worker.heartbeat(lease.lease_id, { counter: 1, progress: { phase: 'running' } });
    expect(worker.session.opened).toBe(2);
  });

  it('opens a new session against a node restarted on the same address, which forgot every token', async () => {
    const w = await setup();
    const link = w.queen();
    await link.workers();
    const port = Number(new URL(w.url).port);
    await w.server.close();
    const again = new NodeServer({ node: w.node, clock: w.clock, random: new SeededRandom(9), admitted: { queens: [queenA.id], workers: [] } });
    servers.push(again);
    await again.listen(port);
    // The kept-alive connection died with the old server: that first call may get no reply, as
    // over any network, and the caller's retry goes through.
    const workers = await link.workers().catch((error: unknown) => {
      if (error instanceof NoReply) return link.workers();
      throw error;
    });
    expect(workers).toEqual([]);
    expect(link.session.opened).toBe(2);
  });

  it('reports a node that is not listening as no reply', async () => {
    const w = await setup();
    const link = w.queen();
    await w.server.close();
    expect(await codeOf(link.workers())).toBe('no_reply');
  });
});

describe('a reply has a size limit', () => {
  const plain: Server[] = [];
  afterEach(() => {
    for (const server of plain.splice(0)) {
      server.closeAllConnections();
      server.close();
    }
  });

  /** Opens sessions as a node would, then answers every other call with `answer`. */
  async function hostile(answer: (res: ServerResponse) => void): Promise<string> {
    const server = createServer((req, res) => {
      if (!req.url!.startsWith('/v1/auth/')) return answer(res);
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(req.url!.endsWith('challenge') ? { nonce: 'n' } : { token: 't' }));
    });
    plain.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  /** Writes for as long as the other side reads; returns how much was taken. */
  function flood(res: ServerResponse, type: string): { sent: number } {
    const count = { sent: 0 };
    const chunk = Buffer.alloc(256 * 1024, 0x20);
    res.writeHead(200, { 'content-type': type });
    const more = (): void => {
      while (!res.destroyed) {
        count.sent += chunk.length;
        if (!res.write(chunk)) return void res.once('drain', more);
      }
    };
    more();
    return count;
  }

  it('a JSON reply that never ends is cut past the limit and counts as no reply', async () => {
    let count = { sent: 0 };
    const url = await hostile((res) => (count = flood(res, 'application/json')));
    expect(await codeOf(new HttpQueenLink({ url, key: queenA }).workers())).toBe('no_reply');
    // What the sockets hold on top of the limit is the system's, a few MB at most.
    expect(count.sent).toBeLessThan(MAX_REPLY_JSON_BYTES + 16 * 1024 * 1024);
  });

  it('a blob over the limit is no reply, and one right at it arrives whole', async () => {
    const send = (size: number) => (res: ServerResponse) => {
      res.setHeader('content-type', 'application/octet-stream');
      res.end(Buffer.alloc(size, 7));
    };
    const over = new HttpNodeLink({ url: await hostile(send(1_001)), key: workerA, maxBlobBytes: 1_000 });
    expect(await codeOf(over.getBlob(queenA.id, 'a'.repeat(64)).then(gather))).toBe('no_reply');
    const exact = new HttpNodeLink({ url: await hostile(send(1_000)), key: workerA, maxBlobBytes: 1_000 });
    expect(await gather(await exact.getBlob(queenA.id, 'a'.repeat(64)))).toEqual(new Uint8Array(1_000).fill(7));
  });

  it('a JSON reply larger than one request may be still arrives: a job with many results', async () => {
    const value = ['x'.repeat(3 * 1024 * 1024)];
    const url = await hostile((res) => {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(value));
    });
    expect(await new HttpQueenLink({ url, key: queenA }).results('j')).toEqual(value);
  });
});

describe('node over HTTP: errors', () => {
  /** A node whose status call throws the error code named by the job id. */
  function throwing(): Node {
    return {
      jobs: {
        status: (_queen: string, jobId: string) => {
          throw new NectaryError(jobId as ErrorCode, `thrown ${jobId}`, { details: { probe: jobId } });
        },
      },
      leases: {},
      feed: {},
      conduct: { count: () => undefined, heard: () => undefined },
    } as unknown as Node;
  }

  it.each(ALL_ERROR_CODES)('carries %s across the wire with its HTTP status and back as the same code', async (code) => {
    const w = await setup(throwing());
    const token = await tokenFor(w.url, queenA, 'queen');
    const reply = await raw(w.url, 'GET', `/v1/jobs/${code}`, { token });
    expect([reply.status, reply.json.error?.code]).toEqual([ERROR_CODES[code].http, code]);
    let caught: unknown;
    try {
      await w.queen().status(code);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(NectaryError);
    expect((caught as NectaryError).code).toBe(code);
    expect((caught as NectaryError).details).toEqual({ probe: code });
  });

  it('answers what is not a node error with internal (500)', async () => {
    const node = { jobs: { workers: () => { throw new Error('boom'); } }, leases: {}, feed: {} } as unknown as Node;
    const w = await setup(node);
    const token = await tokenFor(w.url, queenA, 'queen');
    const reply = await raw(w.url, 'GET', '/v1/workers', { token });
    expect([reply.status, reply.json.error?.code]).toEqual([500, 'internal']);
  });

  it('answers an unknown route with not_found and a body that is not JSON with bad_request', async () => {
    const w = await setup();
    const token = await tokenFor(w.url, queenA, 'queen');
    expect((await raw(w.url, 'GET', '/v1/nothing', { token })).json.error?.code).toBe('not_found');
    const reply = await raw(w.url, 'POST', '/v1/jobs', { token, bytes: utf8('{not json') });
    expect([reply.status, reply.json.error?.code]).toEqual([400, 'bad_request']);
  });
});

describe('node over HTTP: a claim that waits', () => {
  const settled = async (what: () => boolean): Promise<void> => {
    for (let turn = 0; turn < 2_000 && !what(); turn += 1) await new Promise((resolve) => setImmediate(resolve));
    expect(what()).toBe(true);
  };

  it('is held as long as it asks, and answered with the job the moment one is submitted', async () => {
    const w = await setup();
    const claim = w.worker().claim('c1', OFFER, 25_000);
    await settled(() => w.server.parked === 1);
    const queen = w.queen();
    await queen.putBlob(NOTES.sha256, NOTES.bytes);
    const draft = agentJob(queenA, keys);
    await queen.submit(sealed('job', draft, queenA));
    expect((await claim).lease).not.toBeNull();
    expect(w.clock.nowMs()).toBe(T0);
    expect(w.server.parked).toBe(0);

    const empty = w.worker(workerB).claim('c1', OFFER, 25_000);
    await settled(() => w.server.parked === 1);
    w.clock.advance(25_000);
    expect(await empty).toEqual({ lease: null, gone: [] });
  });

  it('from a worker of before, which asks for no wait, is answered at once', async () => {
    const w = await setup();
    const token = await tokenFor(w.url, workerA, 'worker');
    const { status, json } = await raw(w.url, 'POST', '/v1/claims', { token, json: { claim_id: 'c1', offer: OFFER } });
    expect([status, json]).toEqual([200, { lease: null, gone: [] }]);
    for (const wait_s of [-1, 'long', 1e9, null]) {
      expect((await raw(w.url, 'POST', '/v1/claims', { token, json: { claim_id: 'c2', offer: OFFER, wait_s } })).json.error?.code).toBe('bad_request');
    }
  });

  it('whose worker hung up is dropped: the job that comes next is given to nobody', async () => {
    const w = await setup();
    const cut = new AbortController();
    const claim = w.worker().claim('c1', OFFER, 25_000, cut.signal);
    await settled(() => w.server.parked === 1);
    cut.abort();
    await expect(claim).rejects.toBeInstanceOf(NoReply);
    await settled(() => w.server.parked === 0);
    const queen = w.queen();
    await queen.putBlob(NOTES.sha256, NOTES.bytes);
    const draft = agentJob(queenA, keys);
    await queen.submit(sealed('job', draft, queenA));
    expect(await queen.status(draft.job_id)).toMatchObject({ state: 'queued', attempts_used: 0 });
  });

  it('whose worker is taken out while it waits is told so', async () => {
    const w = await setup();
    const claim = w.worker().claim('c1', OFFER, 25_000);
    await settled(() => w.server.parked === 1);
    const admitted = { queens: [queenA.id], workers: [workerB.id] };
    w.server.admit(admitted);
    w.node.admit(admitted);
    expect(await codeOf(claim)).toBe('forbidden');
  });
});
