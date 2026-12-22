// The node over HTTP: the API table of ARCHITECTURE.md section 6 mapped onto `Jobs`, `Leases` and
// `EventFeed`. This file only moves calls and checks who makes them; what a call means lives in the
// classes behind it.
//
// Sessions: a client asks for a challenge, signs it with its key, and gets a bearer token with a
// role. The token only lets it call; anything a donor acts on is still a signed envelope. Tokens
// live in memory: a restarted node forgets them, and clients get a new one by themselves.

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { z } from 'zod';
import {
  asNectaryError,
  ERROR_CODES,
  errorToWire,
  fromBase64Url,
  isKeyId,
  NectaryError,
  open,
  toBase64Url,
  utf8,
  verify,
  type KeyId,
} from '../protocol/index.ts';
import type { Clock, Random } from '../ports.ts';
import type { Node } from './node.ts';
import { parseWire } from './wire.ts';

export type Role = 'project' | 'donor';

export const DEFAULT_SESSION_MS = 3_600_000;
/** A challenge not answered within this is forgotten. */
export const CHALLENGE_MS = 60_000;
/** JSON bodies: an envelope is at most 256 KiB of payload, base64 makes it a third larger. */
export const MAX_JSON_BYTES = 1024 * 1024;
export const DEFAULT_MAX_BLOB_BYTES = 64 * 1024 * 1024;

/**
 * What a client signs to open a session. Its own prefix, so a signature made here can never pass
 * for an envelope's, nor the other way round.
 */
export function sessionInput(role: Role, nonce: string): Uint8Array {
  return utf8(`nectary/session.v1\n${role}\n${nonce}`);
}

export interface NodeServerOptions {
  node: Node;
  clock: Clock;
  random: Random;
  /** Keys admitted to the node, by role. Admission by invitation fills these later. */
  admitted: { projects: KeyId[]; donors: KeyId[] };
  sessionMs?: number;
  maxBlobBytes?: number;
}

interface Session {
  key: KeyId;
  role: Role;
  until_ms: number;
}

interface Challenge {
  key: KeyId;
  role: Role;
  until_ms: number;
  /** The token it was answered with: the same session call sent twice gets the same token. */
  token: string | null;
}

const RoleSchema = z.enum(['project', 'donor']);
const ChallengeBody = z.object({ key: z.custom<KeyId>(isKeyId, 'not a key id'), role: RoleSchema });
const SessionBody = ChallengeBody.extend({ nonce: z.string().min(1).max(128), sig: z.string().min(1).max(256) });
const ClaimBody = z.object({ claim_id: z.unknown(), offer: z.unknown() });
const SHA256 = /^[0-9a-f]{64}$/;

/** The decoded parts of a request a route needs. */
interface Call {
  session: Session;
  params: string[];
  query: URLSearchParams;
  body: () => Promise<unknown>;
  bytes: () => Promise<Uint8Array>;
}

type Reply = { json: unknown } | { bytes: Uint8Array } | { none: true };

interface Route {
  method: string;
  path: RegExp;
  role: Role | 'any';
  handle: (call: Call) => Reply | Promise<Reply>;
}

export class NodeServer {
  private readonly node: Node;
  private readonly clock: Clock;
  private readonly random: Random;
  private readonly projects: Set<KeyId>;
  private readonly donors: Set<KeyId>;
  private readonly sessionMs: number;
  private readonly maxBlobBytes: number;
  private readonly challenges = new Map<string, Challenge>();
  private readonly sessions = new Map<string, Session>();
  private readonly routes: Route[];
  private server: Server | null = null;
  /**
   * Long polls waiting on the node's clock for an event. A test on a virtual clock reads it to
   * tell a request that is still travelling from one that waits for time to pass.
   */
  parked = 0;
  /** Sessions opened since start, renewals included. */
  opened = 0;

  constructor(options: NodeServerOptions) {
    this.node = options.node;
    this.clock = options.clock;
    this.random = options.random;
    this.projects = new Set(options.admitted.projects);
    this.donors = new Set(options.admitted.donors);
    this.sessionMs = options.sessionMs ?? DEFAULT_SESSION_MS;
    this.maxBlobBytes = options.maxBlobBytes ?? DEFAULT_MAX_BLOB_BYTES;
    this.routes = this.table();
  }

  /** Starts listening; resolves with the base URL. Port 0 takes a free one. */
  async listen(port = 0, host = '127.0.0.1'): Promise<string> {
    const server = createServer((req, res) => void this.handle(req, res));
    this.server = server;
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => {
        server.off('error', reject);
        resolve();
      });
    });
    const address = server.address() as AddressInfo;
    return `http://${host}:${address.port}`;
  }

  /** Stops listening and cuts every open connection, long polls included. */
  async close(): Promise<void> {
    const server = this.server;
    if (server === null) return;
    this.server = null;
    const closed = new Promise<void>((resolve) => server.close(() => resolve()));
    server.closeAllConnections();
    await closed;
  }

  /** One request. Never throws: every failure leaves as the error shape with its code's status. */
  async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const reply = await this.dispatch(req);
      if ('json' in reply) send(res, 200, 'application/json', utf8(JSON.stringify(reply.json ?? null)));
      else if ('bytes' in reply) send(res, 200, 'application/octet-stream', reply.bytes);
      else send(res, 204, null, null);
    } catch (thrown) {
      const error = asNectaryError(thrown);
      send(res, ERROR_CODES[error.code].http, 'application/json', utf8(JSON.stringify(errorToWire(error))));
    }
  }

  private async dispatch(req: IncomingMessage): Promise<Reply> {
    const url = new URL(req.url ?? '/', 'http://node');
    const method = req.method ?? 'GET';
    const body = () => readBody(req, MAX_JSON_BYTES).then((bytes) => parseJson(bytes));
    if (method === 'POST' && url.pathname === '/v1/auth/challenge') return { json: this.challenge(await body()) };
    if (method === 'POST' && url.pathname === '/v1/auth/session') return { json: this.session(await body()) };

    for (const route of this.routes) {
      if (route.method !== method) continue;
      const match = route.path.exec(url.pathname);
      if (match === null) continue;
      const session = this.authenticate(req);
      if (route.role !== 'any' && session.role !== route.role) {
        throw new NectaryError('forbidden', `this call is for the ${route.role} role`);
      }
      return route.handle({
        session,
        params: match.slice(1).map((part) => decodeURIComponent(part)),
        query: url.searchParams,
        body,
        bytes: () => readBody(req, this.maxBlobBytes),
      });
    }
    throw new NectaryError('not_found', `no route ${method} ${url.pathname}`);
  }

  // ---- sessions ----------------------------------------------------------------------------------

  private challenge(raw: unknown): { nonce: string; expires_at_ms: number } {
    const { key, role } = parseWire(ChallengeBody, 'challenge', raw);
    this.mustBeAdmitted(key, role);
    this.forgetOld();
    const nonce = toBase64Url(this.random.bytes(32));
    const until_ms = this.clock.nowMs() + CHALLENGE_MS;
    this.challenges.set(nonce, { key, role, until_ms, token: null });
    return { nonce, expires_at_ms: until_ms };
  }

  private session(raw: unknown): { token: string; expires_at_ms: number } {
    const { key, role, nonce, sig } = parseWire(SessionBody, 'session', raw);
    this.mustBeAdmitted(key, role);
    this.forgetOld();
    const challenge = this.challenges.get(nonce);
    if (challenge === undefined || challenge.key !== key || challenge.role !== role) {
      throw new NectaryError('unauthenticated', 'unknown or expired challenge: ask for a new one');
    }
    const signature = fromBase64Url(sig);
    if (signature === null || !verify(key, sessionInput(role, nonce), signature)) {
      throw new NectaryError('bad_signature', 'the challenge signature does not verify');
    }
    const known = challenge.token === null ? undefined : this.sessions.get(challenge.token);
    if (known !== undefined) return { token: challenge.token!, expires_at_ms: known.until_ms };
    const token = toBase64Url(this.random.bytes(32));
    const until_ms = this.clock.nowMs() + this.sessionMs;
    this.sessions.set(token, { key, role, until_ms });
    challenge.token = token;
    this.opened += 1;
    return { token, expires_at_ms: until_ms };
  }

  private authenticate(req: IncomingMessage): Session {
    const header = req.headers.authorization ?? '';
    const token = header.startsWith('Bearer ') ? header.slice('Bearer '.length) : '';
    const session = this.sessions.get(token);
    if (session === undefined || session.until_ms <= this.clock.nowMs()) {
      throw new NectaryError('unauthenticated', 'no valid session: open a new one');
    }
    // Admission can be withdrawn while a token lives.
    this.mustBeAdmitted(session.key, session.role);
    return session;
  }

  private mustBeAdmitted(key: KeyId, role: Role): void {
    const admitted = role === 'project' ? this.projects : this.donors;
    if (!admitted.has(key)) throw new NectaryError('forbidden', `this key is not admitted as a ${role}`);
  }

  private forgetOld(): void {
    const now = this.clock.nowMs();
    for (const [token, session] of this.sessions) if (session.until_ms <= now) this.sessions.delete(token);
    for (const [nonce, challenge] of this.challenges) {
      const tokenAlive = challenge.token !== null && this.sessions.has(challenge.token);
      if (challenge.until_ms <= now && !tokenAlive) this.challenges.delete(nonce);
    }
  }

  // ---- the API table -----------------------------------------------------------------------------

  private table(): Route[] {
    // Read through `this.node` on every call: a host may swap the node behind the server.
    const jobs = () => this.node.jobs;
    const leases = () => this.node.leases;
    const id = '([^/]+)';
    return [
      {
        method: 'POST',
        path: /^\/v1\/jobs$/,
        role: 'project',
        handle: async ({ session, body }) => ({ json: jobs().submit(ownEnvelope(session, await body())) }),
      },
      {
        method: 'POST',
        path: new RegExp(`^/v1/jobs/${id}/followups$`),
        role: 'project',
        handle: async ({ session, params, body }) => ({ json: jobs().followup(ownEnvelope(session, await body(), params[0])) }),
      },
      {
        method: 'POST',
        path: new RegExp(`^/v1/jobs/${id}/cancel$`),
        role: 'project',
        handle: async ({ session, params, body }) => ({ json: jobs().cancel(ownEnvelope(session, await body(), params[0])) }),
      },
      {
        method: 'POST',
        path: new RegExp(`^/v1/jobs/${id}/close$`),
        role: 'project',
        handle: ({ session, params }) => ({ json: jobs().close(session.key, params[0]!) }),
      },
      {
        method: 'GET',
        path: new RegExp(`^/v1/jobs/${id}$`),
        role: 'project',
        handle: ({ session, params }) => ({ json: jobs().status(session.key, params[0]!) }),
      },
      {
        method: 'GET',
        path: new RegExp(`^/v1/jobs/${id}/results$`),
        role: 'project',
        handle: ({ session, params }) => ({ json: jobs().results(session.key, params[0]!) }),
      },
      {
        method: 'GET',
        path: /^\/v1\/events$/,
        role: 'project',
        handle: async ({ session, query }) => {
          const cursor = wholeNumber(query.get('cursor') ?? '0', 'cursor');
          const waitMs = Math.round(seconds(query.get('wait_s') ?? '0') * 1000);
          return { json: await this.park(this.node.feed.events(session.key, cursor, waitMs)) };
        },
      },
      {
        method: 'GET',
        path: /^\/v1\/workers$/,
        role: 'project',
        handle: ({ session }) => ({ json: jobs().workers(session.key) }),
      },
      {
        method: 'PUT',
        path: new RegExp(`^/v1/blobs/${id}$`),
        role: 'any',
        handle: async ({ session, params, query, bytes }) => {
          const sha256 = blobHash(params[0]!);
          const data = await bytes();
          if (session.role === 'project') jobs().putBlob(session.key, sha256, data);
          else leases().putBlob(session.key, projectOf(query), sha256, data);
          return { none: true };
        },
      },
      {
        method: 'GET',
        path: new RegExp(`^/v1/blobs/${id}$`),
        role: 'any',
        handle: ({ session, params, query }) => {
          const sha256 = blobHash(params[0]!);
          const data =
            session.role === 'project' ? jobs().getBlob(session.key, sha256) : leases().getBlob(session.key, projectOf(query), sha256);
          return { bytes: data };
        },
      },
      {
        method: 'POST',
        path: /^\/v1\/claims$/,
        role: 'donor',
        handle: async ({ session, body }) => {
          const { claim_id, offer } = parseWire(ClaimBody, 'claim', await body());
          return { json: leases().claim(session.key, claim_id as string, offer as never) };
        },
      },
      {
        method: 'POST',
        path: new RegExp(`^/v1/leases/${id}/heartbeat$`),
        role: 'donor',
        handle: async ({ session, params, body }) => ({ json: leases().heartbeat(session.key, params[0]!, (await body()) as never) }),
      },
      {
        method: 'POST',
        path: new RegExp(`^/v1/leases/${id}/result$`),
        role: 'donor',
        handle: async ({ params, body }) => ({ json: leases().result(params[0]!, await body()) }),
      },
    ];
  }

  private async park<T>(pending: Promise<T>): Promise<T> {
    let settled = false;
    const watched = pending.finally(() => {
      settled = true;
    });
    // Answered at once when events are ready: only a poll still open after that waits on time.
    await new Promise<void>((resolve) => setImmediate(resolve));
    if (settled) return watched;
    this.parked += 1;
    try {
      return await watched;
    } finally {
      this.parked -= 1;
    }
  }
}

/**
 * The envelope a project sends must be its own: signed by the session's key and, for a call on a
 * job, about that job. Everything else is checked by the node behind.
 */
function ownEnvelope(session: Session, raw: unknown, jobId?: string): unknown {
  const opened = open(raw);
  if (opened.key !== session.key) throw new NectaryError('forbidden', 'the envelope is not signed by this session\'s key');
  if (jobId !== undefined && (opened.payload as { job_id?: unknown }).job_id !== jobId) {
    throw new NectaryError('bad_request', 'the envelope is about another job than the path');
  }
  return raw;
}

function projectOf(query: URLSearchParams): KeyId {
  const project = query.get('project');
  if (!isKeyId(project)) throw new NectaryError('bad_request', 'a donor names the project of a blob: ?project=<key id>');
  return project;
}

function blobHash(value: string): string {
  if (!SHA256.test(value)) throw new NectaryError('bad_request', 'a blob is named by its SHA-256, 64 lowercase hex digits');
  return value;
}

function wholeNumber(value: string, what: string): number {
  if (!/^\d{1,15}$/.test(value)) throw new NectaryError('bad_request', `${what} must be a whole number, 0 or more`);
  return Number(value);
}

function seconds(value: string): number {
  if (!/^\d{1,6}(\.\d{1,3})?$/.test(value)) throw new NectaryError('bad_request', 'wait_s must be a number of seconds, 0 or more');
  return Number(value);
}

function parseJson(bytes: Uint8Array): unknown {
  try {
    return JSON.parse(Buffer.from(bytes).toString('utf8'));
  } catch {
    throw new NectaryError('bad_request', 'the body is not JSON');
  }
}

function readBody(req: IncomingMessage, limit: number): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let over = false;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) over = true;
      else if (!over) chunks.push(chunk);
    });
    req.on('end', () => {
      if (over) reject(new NectaryError('too_large', 'the body is over the limit', { details: { limit } }));
      else resolve(new Uint8Array(Buffer.concat(chunks)));
    });
    req.on('error', reject);
  });
}

function send(res: ServerResponse, status: number, type: string | null, body: Uint8Array | null): void {
  if (res.headersSent || res.destroyed) return;
  const headers: Record<string, string | number> = { 'content-length': body?.length ?? 0 };
  if (type !== null) headers['content-type'] = type;
  res.writeHead(status, headers);
  res.end(body === null ? undefined : Buffer.from(body));
}
