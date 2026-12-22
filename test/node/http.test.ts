import { afterEach, describe, expect, it } from 'vitest';
import { HttpProjectLink } from '../../src/bridge/index.ts';
import { HttpNodeLink, HttpSession, NoReply } from '../../src/donor/index.ts';
import { MemoryStore, Node, NodeServer, sessionInput, type Offer } from '../../src/node/index.ts';
import {
  ALL_ERROR_CODES,
  ERROR_CODES,
  NectaryError,
  seal,
  sha256Hex,
  toBase64Url,
  utf8,
  type ErrorCode,
  type KeyPair,
} from '../../src/protocol/index.ts';
import { agentJob, doneResult, newKeyPair, NOTES, SeededRandom, T0, VirtualClock } from '../../src/testkit/index.ts';

const keys = new SeededRandom(1207);
const projectA = newKeyPair(keys);
const projectB = newKeyPair(keys);
const donorA = newKeyPair(keys);
const donorB = newKeyPair(keys);
const stranger = newKeyPair(keys);

const outBytes = utf8('summary\n');
const outFile = { name: 'summary.md', size: outBytes.length, sha256: sha256Hex(outBytes) };

const OFFER: Offer = {
  kinds: ['agent', 'command'],
  adapters: ['fake'],
  sandboxes: ['docker'],
  images: [],
  resources: {},
  projects: [projectA.id, projectB.id],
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
    admitted: { projects: [projectA.id, projectB.id], donors: [donorA.id, donorB.id] },
    ...(sessionMs === undefined ? {} : { sessionMs }),
  });
  servers.push(server);
  const url = await server.listen();
  const project = (key: KeyPair = projectA) => new HttpProjectLink({ url, key });
  const donor = (key: KeyPair = donorA) => new HttpNodeLink({ url, key });
  return { store, clock, node: real, server, url, project, donor };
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

async function tokenFor(url: string, key: KeyPair, role: 'project' | 'donor'): Promise<string> {
  const { json } = await raw(url, 'POST', '/v1/auth/challenge', { json: { key: key.id, role } });
  const nonce = json.nonce as string;
  const sig = toBase64Url(key.sign(sessionInput(role, nonce)));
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

/** A submitted job held by donor A through HTTP, with its upload ready. */
async function heldJob(w: Awaited<ReturnType<typeof setup>>) {
  const project = w.project();
  await project.putBlob(NOTES.sha256, NOTES.bytes);
  const draft = agentJob(projectA, keys);
  const { sha256 } = await project.submit(seal('job', draft, projectA));
  const donor = w.donor();
  const reply = await donor.claim('c1', OFFER);
  return { project, donor, job: { job_id: draft.job_id, sha256 }, lease: reply.lease! };
}

describe('node over HTTP: the project side', () => {
  it('submits, reads status, events, workers and blobs, as the node in process would answer', async () => {
    const w = await setup();
    const link = w.project();
    await link.putBlob(NOTES.sha256, NOTES.bytes);
    const draft = agentJob(projectA, keys);
    const envelope = seal('job', draft, projectA);
    const answer = await link.submit(envelope);
    expect(answer).toEqual(w.node.jobs.submit(envelope));
    expect(await link.status(draft.job_id)).toEqual(w.node.jobs.status(projectA.id, draft.job_id));
    expect(await link.events(0, 0)).toEqual([expect.objectContaining({ cursor: 1, kind: 'submitted', job_id: draft.job_id })]);
    expect(await link.results(draft.job_id)).toEqual([]);
    expect(await link.workers()).toEqual([]);
    expect(await link.getBlob(NOTES.sha256)).toEqual(NOTES.bytes);
    await link.cancel(seal('cancel', { job_id: draft.job_id, project: projectA.id, reason: 'done here' }, projectA));
    expect(await link.close(draft.job_id)).toEqual({ job_id: draft.job_id, state: 'closed' });
  });

  it('answers a submit sent twice with the same answer, and keeps one job', async () => {
    const w = await setup();
    const link = w.project();
    await link.putBlob(NOTES.sha256, NOTES.bytes);
    const envelope = seal('job', agentJob(projectA, keys), projectA);
    expect(await link.submit(envelope)).toEqual(await link.submit(envelope));
    expect(w.store.listJobs(projectA.id)).toHaveLength(1);
  });

  it('holds a long poll until an event is committed, and counts it as parked meanwhile', async () => {
    const w = await setup();
    const link = w.project();
    await link.putBlob(NOTES.sha256, NOTES.bytes);
    const polling = link.events(0, 20_000);
    while (w.server.parked === 0) await new Promise((resolve) => setImmediate(resolve));
    const draft = agentJob(projectA, keys);
    w.node.jobs.submit(seal('job', draft, projectA));
    expect(await polling).toEqual([expect.objectContaining({ kind: 'submitted', job_id: draft.job_id })]);
    expect(w.server.parked).toBe(0);
  });

  it('ends a long poll with no events once its wait has passed on the node clock', async () => {
    const w = await setup();
    const polling = w.project().events(0, 20_000);
    while (w.server.parked === 0) await new Promise((resolve) => setImmediate(resolve));
    w.clock.advance(20_000);
    expect(await polling).toEqual([]);
  });

  it('refuses an envelope signed by another project than the session, with forbidden', async () => {
    const w = await setup();
    const envelope = seal('job', agentJob(projectB, keys, { inputs: [] }), projectB);
    expect(await codeOf(w.project(projectA).submit(envelope))).toBe('forbidden');
    expect(w.store.listJobs(projectB.id)).toEqual([]);
  });

  it('refuses a follow-up whose job is not the one in the path, with bad_request', async () => {
    const w = await setup();
    const token = await tokenFor(w.url, projectA, 'project');
    const followup = seal(
      'followup',
      { job_id: 'a'.repeat(32), project: projectA.id, seq: 1, prev_result: 'b'.repeat(64), instructions: 'x', expires_at_ms: T0 + 60_000 },
      projectA,
    );
    const reply = await raw(w.url, 'POST', `/v1/jobs/${'c'.repeat(32)}/followups`, { token, json: followup });
    expect([reply.status, reply.json.error?.code]).toEqual([400, 'bad_request']);
  });

  it('answers a blob whose bytes are not its hash with hash_mismatch, and stores nothing', async () => {
    const w = await setup();
    expect(await codeOf(w.project().putBlob(NOTES.sha256, utf8('other')))).toBe('hash_mismatch');
    expect(w.store.getBlob(projectA.id, NOTES.sha256)).toBeNull();
  });
});

describe('node over HTTP: the donor side', () => {
  it('claims, beats, uploads and hands in a result; a repeat of each gets the same answer', async () => {
    const w = await setup();
    const { donor, job, lease } = await heldJob(w);
    expect((await donor.claim('c1', OFFER)).lease).toEqual(lease);
    const beat = { counter: 1, progress: { phase: 'running' as const } };
    expect(await donor.heartbeat(lease.lease_id, beat)).toEqual(await donor.heartbeat(lease.lease_id, beat));
    await donor.putBlob(projectA.id, outFile.sha256, outBytes);
    await donor.putBlob(projectA.id, outFile.sha256, outBytes);
    const result = seal('result', doneResult(donorA, job, { files: [outFile] }), donorA);
    const answer = await donor.result(lease.lease_id, result);
    expect(await donor.result(lease.lease_id, result)).toEqual(answer);
    expect(w.store.getJob(projectA.id, job.job_id)?.state).toBe('done');
  });

  it('lets a donor read a blob of a project it holds a lease for, and no other donor', async () => {
    const w = await setup();
    await heldJob(w);
    const token = await tokenFor(w.url, donorA, 'donor');
    const path = `/v1/blobs/${NOTES.sha256}?project=${encodeURIComponent(projectA.id)}`;
    const reply = await fetch(w.url + path, { headers: { authorization: `Bearer ${token}` } });
    expect(new Uint8Array(await reply.arrayBuffer())).toEqual(NOTES.bytes);
    const other = await raw(w.url, 'GET', path, { token: await tokenFor(w.url, donorB, 'donor') });
    expect([other.status, other.json.error?.code]).toEqual([403, 'forbidden']);
  });

  it('refuses a donor upload into a project it never held a lease for, with forbidden', async () => {
    const w = await setup();
    await heldJob(w);
    expect(await codeOf(w.donor(donorB).putBlob(projectA.id, outFile.sha256, outBytes))).toBe('forbidden');
    expect(await codeOf(w.donor(donorA).putBlob(projectB.id, outFile.sha256, outBytes))).toBe('forbidden');
  });
});

describe('node over HTTP: sessions', () => {
  it('answers a call without a session with unauthenticated (401)', async () => {
    const w = await setup();
    const reply = await raw(w.url, 'GET', '/v1/workers');
    expect([reply.status, reply.json.error?.code]).toEqual([401, 'unauthenticated']);
  });

  it('keeps a donor token off project routes and a project token off donor routes, with forbidden', async () => {
    const w = await setup();
    const donorToken = await tokenFor(w.url, donorA, 'donor');
    const projectToken = await tokenFor(w.url, projectA, 'project');
    for (const [method, path] of [
      ['GET', '/v1/workers'],
      ['GET', `/v1/jobs/${'a'.repeat(32)}`],
      ['POST', '/v1/jobs'],
      ['GET', '/v1/events?cursor=0&wait_s=0'],
    ] as const) {
      const reply = await raw(w.url, method, path, { token: donorToken, json: method === 'POST' ? {} : undefined });
      expect([path, reply.status, reply.json.error?.code]).toEqual([path, 403, 'forbidden']);
    }
    const claim = await raw(w.url, 'POST', '/v1/claims', { token: projectToken, json: { claim_id: 'c1', offer: OFFER } });
    expect([claim.status, claim.json.error?.code]).toEqual([403, 'forbidden']);
  });

  it('opens no session for a key that is not admitted, or not in that role', async () => {
    const w = await setup();
    expect(await codeOf(new HttpSession({ url: w.url, key: stranger, role: 'project' }).call({ method: 'GET', path: '/v1/workers' }))).toBe('forbidden');
    expect(await codeOf(new HttpSession({ url: w.url, key: donorA, role: 'project' }).call({ method: 'GET', path: '/v1/workers' }))).toBe('forbidden');
  });

  it('answers a session call sent twice with the same token, and a challenge asked twice with two usable nonces', async () => {
    const w = await setup();
    const ask = () => raw(w.url, 'POST', '/v1/auth/challenge', { json: { key: projectA.id, role: 'project' } });
    const [first, second] = [(await ask()).json.nonce as string, (await ask()).json.nonce as string];
    expect(first).not.toBe(second);
    const open = (nonce: string) =>
      raw(w.url, 'POST', '/v1/auth/session', {
        json: { key: projectA.id, role: 'project', nonce, sig: toBase64Url(projectA.sign(sessionInput('project', nonce))) },
      });
    const once = await open(first);
    expect((await open(first)).json).toEqual(once.json);
    expect((await open(second)).status).toBe(200);
    expect((await raw(w.url, 'GET', '/v1/workers', { token: once.json.token as string })).status).toBe(200);
  });

  it('refuses a challenge signed by another key, with bad_signature', async () => {
    const w = await setup();
    const { json } = await raw(w.url, 'POST', '/v1/auth/challenge', { json: { key: projectA.id, role: 'project' } });
    const nonce = json.nonce as string;
    const reply = await raw(w.url, 'POST', '/v1/auth/session', {
      json: { key: projectA.id, role: 'project', nonce, sig: toBase64Url(projectB.sign(sessionInput('project', nonce))) },
    });
    expect([reply.status, reply.json.error?.code]).toEqual([400, 'bad_signature']);
  });

  it('refuses a signature made for the other role, with bad_signature', async () => {
    const w = await setup();
    const { json } = await raw(w.url, 'POST', '/v1/auth/challenge', { json: { key: projectA.id, role: 'project' } });
    const nonce = json.nonce as string;
    const reply = await raw(w.url, 'POST', '/v1/auth/session', {
      json: { key: projectA.id, role: 'project', nonce, sig: toBase64Url(projectA.sign(sessionInput('donor', nonce))) },
    });
    expect(reply.json.error?.code).toBe('bad_signature');
  });

  it('opens a new session by itself once the old one ran out: the caller never sees unauthenticated', async () => {
    const w = await setup(undefined, 30_000);
    const { donor, lease } = await heldJob(w);
    expect(donor.session.opened).toBe(1);
    w.clock.advance(30_000);
    await donor.heartbeat(lease.lease_id, { counter: 1, progress: { phase: 'running' } });
    expect(donor.session.opened).toBe(2);
  });

  it('opens a new session against a node restarted on the same address, which forgot every token', async () => {
    const w = await setup();
    const link = w.project();
    await link.workers();
    const port = Number(new URL(w.url).port);
    await w.server.close();
    const again = new NodeServer({ node: w.node, clock: w.clock, random: new SeededRandom(9), admitted: { projects: [projectA.id], donors: [] } });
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
    const link = w.project();
    await w.server.close();
    expect(await codeOf(link.workers())).toBe('no_reply');
  });
});

describe('node over HTTP: errors', () => {
  /** A node whose status call throws the error code named by the job id. */
  function throwing(): Node {
    return {
      jobs: {
        status: (_project: string, jobId: string) => {
          throw new NectaryError(jobId as ErrorCode, `thrown ${jobId}`, { details: { probe: jobId } });
        },
      },
      leases: {},
      feed: {},
    } as unknown as Node;
  }

  it.each(ALL_ERROR_CODES)('carries %s across the wire with its HTTP status and back as the same code', async (code) => {
    const w = await setup(throwing());
    const token = await tokenFor(w.url, projectA, 'project');
    const reply = await raw(w.url, 'GET', `/v1/jobs/${code}`, { token });
    expect([reply.status, reply.json.error?.code]).toEqual([ERROR_CODES[code].http, code]);
    let caught: unknown;
    try {
      await w.project().status(code);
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
    const token = await tokenFor(w.url, projectA, 'project');
    const reply = await raw(w.url, 'GET', '/v1/workers', { token });
    expect([reply.status, reply.json.error?.code]).toEqual([500, 'internal']);
  });

  it('answers an unknown route with not_found and a body that is not JSON with bad_request', async () => {
    const w = await setup();
    const token = await tokenFor(w.url, projectA, 'project');
    expect((await raw(w.url, 'GET', '/v1/nothing', { token })).json.error?.code).toBe('not_found');
    const reply = await raw(w.url, 'POST', '/v1/jobs', { token, bytes: utf8('{not json') });
    expect([reply.status, reply.json.error?.code]).toEqual([400, 'bad_request']);
  });
});
