// The node over HTTP: each route mapped onto `Jobs`, `Leases` and `EventFeed`. This file only moves
// calls and checks who makes them; what a call means lives in the classes behind it.
//
// Sessions: a client asks for a challenge, signs it with its key, and gets a bearer token with a
// role. The token only lets it call; anything a worker acts on is still a signed envelope. Tokens
// live in memory: a restarted node forgets them, and clients get a new one by themselves.
//
// Safe to expose: whoever reads the wire would get the token and the files, so plain HTTP is served
// on loopback only and everything else needs TLS, but for a container: there the node cannot see who reaches
// it, and whoever publishes its port answers for that. A caller with no session costs the node next to
// nothing: a small body, no memory kept, a cheap check before any signature is verified.

import { createHmac, timingSafeEqual } from 'node:crypto';
import { createServer as createTlsServer } from 'node:https';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { z } from 'zod';
import {
  ERROR_CODES,
  errorToWire,
  fromBase64Url,
  isKeyId,
  NectaryError,
  open,
  sha256Hex,
  toBase64Url,
  utf8,
  verify,
  type ErrorCode,
  type KeyId,
} from '../protocol/index.ts';
import type { Clock, Random } from '../ports.ts';
import type { Admitted, Role } from './admission.ts';
import type { Asked } from './conduct.ts';
import type { FrontAnswer, FrontPage } from './front-page.ts';
import { PIECE_BYTES, type Pieces } from './blob.ts';
import { parseJson, readBody, send, target } from './http-common.ts';
import { invitationId, joinInput, MAX_INVITATION_MS, NAME, type Invitations } from './invitations.ts';
import { isLoopback } from './loopback.ts';
import type { Node } from './node.ts';
import type { NodeTls } from './own-certificate.ts';
import type { BlobIntake } from './quota.ts';
import { parseWire } from './wire.ts';

export const DEFAULT_SESSION_MS = 3_600_000;
/** A challenge not answered within this is forgotten. */
export const CHALLENGE_MS = 60_000;
/** JSON bodies: an envelope is at most 256 KiB of payload, base64 makes it a third larger. */
export const MAX_JSON_BYTES = 1024 * 1024;
/** Bodies of the calls made without a session. */
export const MAX_AUTH_BYTES = 4 * 1024;
/** Sessions one key may have open: past it the oldest goes, and its client opens another by itself. */
export const MAX_SESSIONS_PER_KEY = 256;
export const DEFAULT_MAX_CONNECTIONS = 2_000;
/** Calls one key may make in a minute: far over a worker uploading a full result, under what hurts. */
export const DEFAULT_MAX_CALLS_PER_MINUTE = 6_000;
/**
 * Calls of one key under way at once: an upload or a long poll is one for as long as it lasts. Without
 * it one key could hold every connection of the node, each with a piece of a blob in memory.
 */
export const DEFAULT_MAX_CALLS_AT_ONCE = 200;
const MINUTE_MS = 60_000;
/** A connection that has not sent its headers by then is cut. */
const HEADERS_MS = 10_000;
/** A blob goes through in pieces, so this bounds the disk one upload may take, not the memory. */
export const DEFAULT_MAX_BLOB_BYTES = 2 * 1024 ** 3;
/** Of a program, or its script, that a machine that sends work gives the node to hand out. */
export const MAX_INSTALL_BYTES = 4 * 1024 ** 2;
/** Of a body refused before it was read: what is read and dropped, so its sender gets to see why. */
const MAX_DROPPED_BYTES = 64 * 1024 * 1024;
/** A line that says nothing for this long, either way, is cut. */
const SILENT_MS = 60_000;
/** A body that is not a blob is small: one that takes longer to come is held back on purpose. */
const BODY_MS = 60_000;
/** The same fault is said to the operator once in this long, however many calls meet it. */
const SAME_FAULT_MS = 60_000;
const MAX_FAULTS_KEPT = 100;
/** What an honest worker or bridge is seldom or never answered: counted for the operator, by key. */
const TELLING: readonly ErrorCode[] = ['rate_limited', 'too_large', 'quota_exceeded', 'hash_mismatch', 'bad_request', 'bad_signature', 'forbidden'];

/**
 * What a client signs to open a session. Its own prefix, so a signature made here can never pass
 * for an envelope's, nor the other way round. `origin` is the node as the client knows it (scheme,
 * host and port of the URL it was given): a node that passes on another's challenge gets a signature
 * that is good for itself only.
 */
export function sessionInput(role: Role, nonce: string, origin: string): Uint8Array {
  return utf8(`nectary/session.v2\n${role}\n${origin}\n${nonce}`);
}

/** Roles that only a Nectary too old for this node asks for: its next call would mean nothing here either. */
const OLDER_ROLES: readonly unknown[] = ['project', 'donor'];

/** Says so to one that is too old, where the shape of what it sent would only tell it that a field is wrong. */
function mustSpeakThis(raw: unknown): void {
  if (typeof raw !== 'object' || raw === null || !OLDER_ROLES.includes((raw as { role?: unknown }).role)) return;
  throw new NectaryError('unsupported_version', 'the Nectary that calls is older than this node and must be updated');
}

export interface NodeServerOptions {
  node: Node;
  clock: Clock;
  random: Random;
  /** Keys admitted to the node, by role: `admit` changes them. */
  admitted: Admitted;
  sessionMs?: number;
  maxBlobBytes?: number;
  maxConnections?: number;
  maxCallsPerMinute?: number;
  maxCallsAtOnce?: number;
  /** The longest a body that is not a blob, or one that is refused, may take to come. Default a minute. */
  bodyMs?: number;
  /**
   * URLs clients reach this node by, when they are not the address it listens on: behind a proxy, or
   * by a name. Never taken from what a request says, which its sender chooses.
   */
  publicUrls?: string[];
  /** Certificate chain and private key, PEM. Without them the node listens on loopback only. */
  tls?: NodeTls;
  /**
   * The network this listens on is a container's own: plain HTTP is served on any address of it, and what is
   * published, and the TLS in front, is up to whoever runs the container.
   */
  inContainer?: boolean;
  /** Without them the node gives none, and a key is let in by its operator only. */
  invitations?: Invitations;
  /** A key that asks and is not let in is refused and forgotten, not shown to the operator as waiting. */
  invitedOnly?: boolean;
  /** Told of a call that failed for a reason of the node's own, for its log: the caller is not told what. */
  onProblem?: (text: string) => void;
  /** The page to run the node from, at every path but those of the machines. Without it there is nothing there. */
  page?: FrontPage;
  /**
   * `pins`: how curl is told the certificates of this node, for the line that has a machine get a program from its page;
   * null: any vouched for. `keep`: takes the program and the script of a machine that sends work, to hand them out by
   * their sum; without it the node hands out its own alone.
   */
  install?: { pins: string | null; keep?: (sha256: string, bytes: Uint8Array) => void };
}

interface Session {
  key: KeyId;
  role: Role;
  until_ms: number;
}


const RoleSchema = z.enum(['queen', 'worker']);
/** `name`, `for`: what one that is not let in yet tells whoever runs the node, to be known by. */
const ChallengeBody = z.object({ key: z.custom<KeyId>(isKeyId, 'not a key id'), role: RoleSchema, name: z.string().regex(NAME).optional(), for: z.string().regex(NAME).optional() });
const SessionBody = ChallengeBody.extend({ nonce: z.string().min(1).max(128), sig: z.string().min(1).max(256) });
/** 32 random bytes, or a SHA-256, as base64url. */
const secret = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const JoinBody = z.object({ key: z.custom<KeyId>(isKeyId, 'not a key id'), token: secret, sig: z.string().min(1).max(256), proof: secret.optional() });
const InvitationBody = z.object({ id: z.string().regex(/^[0-9a-f]{64}$/), for_ms: z.number().int().min(1).max(MAX_INVITATION_MS), name: z.string().regex(NAME).optional() });
/** `wait_s`: how long the claim may be held when there is nothing for it. A worker of before sends none, and is answered at once. */
const ClaimBody = z.object({ claim_id: z.unknown(), offer: z.unknown(), wait_s: z.number().min(0).max(86_400).default(0) });
const SHA256 = /^[0-9a-f]{64}$/;

/** The decoded parts of a request a route needs. */
interface Call {
  session: Session;
  params: string[];
  query: URLSearchParams;
  body: () => Promise<unknown>;
  /** The body as it came, when it is small enough to hold. */
  bytes: (limit: number) => Promise<Uint8Array>;
  /** Hands the body on as it comes; stored only when all of it came and is what it is named. */
  into: (intake: BlobIntake) => Promise<void>;
  /** Aborted once the line of the call is closed: nobody is there for an answer. */
  gone: AbortSignal;
}

type Reply = { json: unknown } | { blob: Pieces } | { page: FrontAnswer } | { none: true };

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
  private queens: Set<KeyId>;
  private workers: Set<KeyId>;
  private names: Record<KeyId, string>;
  private readonly sessionMs: number;
  private readonly maxBlobBytes: number;
  /**
   * Challenges are not kept: each carries its own expiry and a mark only this node can make, so
   * asking for them by the million fills nothing. Only the answered ones are, with the token given:
   * the same session call sent twice gets the same token.
   */
  private readonly challengeKey: Uint8Array;
  private readonly answered = new Map<string, { token: string; until_ms: number }>();
  private readonly maxConnections: number;
  private readonly maxCallsPerMinute: number;
  /** Calls of each key in the minute that began at `from_ms`. Admitted keys only, so it stays small. */
  private readonly calls = new Map<KeyId, { from_ms: number; count: number }>();
  private readonly maxCallsAtOnce: number;
  private readonly bodyMs: number;
  /** Calls of each key not yet answered to the end, and the key of each such request. */
  private readonly underWay = new Map<KeyId, number>();
  private readonly callers = new WeakMap<IncomingMessage, KeyId>();
  /** Whose session each request came with. */
  private readonly known = new WeakMap<IncomingMessage, KeyId>();
  private readonly tls: NodeTls | null;
  private readonly inContainer: boolean;
  private readonly invitations: Invitations | null;
  private readonly invitedOnly: boolean;
  private readonly onProblem: (text: string) => void;
  private readonly page: FrontPage | null;
  private readonly install: { pins: string | null; keep?: (sha256: string, bytes: Uint8Array) => void } | null;
  /** When each fault was last said. */
  private readonly faults = new Map<string, number>();
  /** The origins a session signature may name. */
  private readonly origins = new Set<string>();
  private readonly sessions = new Map<string, Session>();
  private readonly routes: Route[];
  private server: Server | null = null;
  /**
   * Long polls waiting on the node's clock, for an event or for a job. A test on a virtual clock reads it to
   * tell a request that is still travelling from one that waits for time to pass.
   */
  parked = 0;
  /** Sessions opened since start, renewals included. */
  opened = 0;

  constructor(options: NodeServerOptions) {
    this.node = options.node;
    this.clock = options.clock;
    this.random = options.random;
    this.queens = new Set(options.admitted.queens);
    this.workers = new Set(options.admitted.workers);
    this.names = { ...options.admitted.names };
    this.sessionMs = options.sessionMs ?? DEFAULT_SESSION_MS;
    this.maxBlobBytes = options.maxBlobBytes ?? DEFAULT_MAX_BLOB_BYTES;
    this.maxConnections = options.maxConnections ?? DEFAULT_MAX_CONNECTIONS;
    this.maxCallsPerMinute = options.maxCallsPerMinute ?? DEFAULT_MAX_CALLS_PER_MINUTE;
    this.maxCallsAtOnce = options.maxCallsAtOnce ?? DEFAULT_MAX_CALLS_AT_ONCE;
    this.bodyMs = options.bodyMs ?? BODY_MS;
    this.tls = options.tls ?? null;
    this.inContainer = options.inContainer ?? false;
    this.invitations = options.invitations ?? null;
    this.invitedOnly = options.invitedOnly ?? false;
    this.onProblem = options.onProblem ?? (() => undefined);
    this.page = options.page ?? null;
    this.install = options.install ?? null;
    for (const url of options.publicUrls ?? []) this.origins.add(new URL(url).origin);
    this.challengeKey = options.random.bytes(32);
    this.routes = this.table();
  }

  /** The keys admitted from now on. The sessions of one left out end at once. */
  admit(admitted: Admitted): void {
    this.queens = new Set(admitted.queens);
    this.workers = new Set(admitted.workers);
    this.names = { ...admitted.names };
    for (const [token, { key, role }] of this.sessions) if (!this.isAdmitted(key, role)) this.sessions.delete(token);
  }

  /** Starts listening; resolves with the base URL. Port 0 takes a free one. */
  async listen(port = 0, host = '127.0.0.1'): Promise<string> {
    if (this.tls === null && !this.inContainer && !isLoopback(host)) {
      throw new Error(`plain HTTP on ${host} would show every token and file to the network: give a TLS certificate, or listen on 127.0.0.1`);
    }
    const onRequest = (req: IncomingMessage, res: ServerResponse) => void this.handle(req, res);
    // A large blob on a slow line takes long: a line is cut for its silence, not for its slowness.
    const limits = { headersTimeout: HEADERS_MS, requestTimeout: 0 };
    const server = this.tls === null ? createServer(limits, onRequest) : createTlsServer({ ...limits, ...this.tls, minVersion: 'TLSv1.2' }, onRequest);
    server.maxConnections = this.maxConnections;
    server.timeout = SILENT_MS;
    this.server = server;
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => {
        server.off('error', reject);
        resolve();
      });
    });
    const address = server.address() as AddressInfo;
    const url = `${this.tls === null ? 'http' : 'https'}://${host}:${address.port}`;
    this.answersAt(url);
    return url;
  }

  /** Takes sessions signed for the node at `url`. This machine's own names all mean the same node. */
  answersAt(url: string): void {
    const { origin, hostname, protocol, port } = new URL(url);
    this.origins.add(origin);
    if (!isLoopback(hostname)) return;
    for (const name of ['127.0.0.1', 'localhost', '[::1]']) this.origins.add(new URL(`${protocol}//${name}:${port}`).origin);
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
    const line = new AbortController();
    res.once('close', () => {
      this.leave(req);
      line.abort();
    });
    try {
      const reply = await this.dispatch(req, line.signal);
      if ('json' in reply) send(res, 200, 'application/json', utf8(JSON.stringify(reply.json ?? null)));
      else if ('blob' in reply) await sendBlob(res, reply.blob);
      else if ('page' in reply) send(res, 200, reply.page.type, typeof reply.page.body === 'string' ? utf8(reply.page.body) : reply.page.body, reply.page.headers);
      else send(res, 204, null, null);
    } catch (thrown) {
      const error = thrown instanceof NectaryError ? thrown : this.fault(req, thrown);
      const key = this.known.get(req);
      if (key !== undefined && TELLING.includes(error.code)) this.node.conduct.count(key, error.code);
      send(res, ERROR_CODES[error.code].http, 'application/json', utf8(JSON.stringify(errorToWire(error))));
    }
    // Refused before its body was read, e.g. with no session: what still comes is dropped, up to
    // what an honest upload could have on its way.
    if (!req.complete) {
      let left = MAX_DROPPED_BYTES;
      // Not for as long as its sender likes: a byte now and then would hold the line with no session at all.
      const late = AbortSignal.timeout(this.bodyMs);
      const cut = (): void => void req.destroy();
      late.addEventListener('abort', cut);
      req.on('close', () => late.removeEventListener('abort', cut));
      req.on('data', (chunk: Buffer) => {
        left -= chunk.length;
        if (left < 0) req.destroy();
      });
    }
  }

  /**
   * What went wrong inside is for whoever runs the node: a message of the store or of the runtime names files
   * and versions, and a caller, admitted or not, has no use for them.
   */
  private fault(req: IncomingMessage, thrown: unknown): NectaryError {
    // Written by the caller, read on the operator's screen: printable, short, and no query.
    const where = `${req.method ?? ''} ${(req.url ?? '').split('?')[0]!}`.replace(/[^\x21-\x7e]+/g, ' ').slice(0, 120);
    const text = `a call failed, ${where}: ${thrown instanceof Error ? thrown.message : String(thrown)}`;
    const now = this.clock.nowMs();
    const last = this.faults.get(text);
    if (last === undefined || now - last >= SAME_FAULT_MS) {
      if (this.faults.size >= MAX_FAULTS_KEPT) this.faults.clear();
      this.faults.set(text, now);
      this.onProblem(text);
    }
    return new NectaryError('internal', 'the node failed on this call and its operator is told: try again later');
  }

  /** One more call of this key is under way, until its answer has gone. */
  private enter(req: IncomingMessage, key: KeyId): void {
    const now = this.underWay.get(key) ?? 0;
    if (now >= this.maxCallsAtOnce) {
      throw new NectaryError('rate_limited', `this key has ${now} calls under way at once, the most it may`, { retryAfterS: 1 });
    }
    this.underWay.set(key, now + 1);
    this.callers.set(req, key);
  }

  private leave(req: IncomingMessage): void {
    const key = this.callers.get(req);
    if (key === undefined) return;
    this.callers.delete(req);
    const left = (this.underWay.get(key) ?? 1) - 1;
    if (left > 0) this.underWay.set(key, left);
    else this.underWay.delete(key);
  }

  private async dispatch(req: IncomingMessage, gone: AbortSignal): Promise<Reply> {
    const url = target(req.url ?? '/');
    const method = req.method ?? 'GET';
    const body = (limit = MAX_JSON_BYTES) => readBody(req, limit, this.bodyMs).then((bytes) => parseJson(bytes));
    if (this.page !== null && !url.pathname.startsWith('/v1/')) return { page: await this.page.answer(req, url.pathname, this.origins, () => body(MAX_AUTH_BYTES)) };
    if (method === 'POST' && url.pathname === '/v1/auth/challenge') return { json: this.challenge(await body(MAX_AUTH_BYTES)) };
    if (method === 'POST' && url.pathname === '/v1/auth/session') return { json: this.session(await body(MAX_AUTH_BYTES)) };
    if (method === 'POST' && url.pathname === '/v1/auth/join') return { json: this.join(await body(MAX_AUTH_BYTES)) };

    for (const route of this.routes) {
      if (route.method !== method) continue;
      const match = route.path.exec(url.pathname);
      if (match === null) continue;
      const session = this.authenticate(req);
      if (route.role !== 'any' && session.role !== route.role) {
        throw new NectaryError('forbidden', `this call is for the ${route.role} role`);
      }
      this.enter(req, session.key);
      return route.handle({
        session,
        params: match.slice(1).map(decoded),
        query: url.searchParams,
        body,
        bytes: (limit) => readBody(req, limit, this.bodyMs),
        into: (intake) => readInto(req, this.maxBlobBytes, intake),
        gone,
      });
    }
    throw new NectaryError('not_found', `no route ${method} ${url.pathname}`);
  }

  // ---- sessions ----------------------------------------------------------------------------------

  private challenge(raw: unknown): { nonce: string; expires_at_ms: number } {
    mustSpeakThis(raw);
    const { key, role, name, for: whom } = parseWire(ChallengeBody, 'challenge', raw);
    this.mustBeLetIn(key, role, { name, for: whom });
    const until_ms = this.clock.nowMs() + CHALLENGE_MS;
    const id = toBase64Url(this.random.bytes(16));
    return { nonce: `${id}.${until_ms}.${toBase64Url(this.mark(key, role, id, until_ms))}`, expires_at_ms: until_ms };
  }

  private session(raw: unknown): { token: string; expires_at_ms: number } {
    mustSpeakThis(raw);
    const { key, role, nonce, sig } = parseWire(SessionBody, 'session', raw);
    this.mustBeLetIn(key, role);
    this.forgetOld();
    const until = this.challengeUntil(key, role, nonce);
    const answered = this.answered.get(nonce);
    if (until === null || (until <= this.clock.nowMs() && answered === undefined)) {
      this.node.conduct.refused();
      throw new NectaryError('unauthenticated', 'unknown or expired challenge: ask for a new one');
    }
    if (!this.isSigned(key, sig, (origin) => sessionInput(role, nonce, origin))) {
      this.node.conduct.count(key, 'session_signature');
      throw this.wrongSignature('challenge');
    }
    const known = answered === undefined ? undefined : this.sessions.get(answered.token);
    if (answered !== undefined && known !== undefined) return { token: answered.token, expires_at_ms: known.until_ms };
    const token = toBase64Url(this.random.bytes(32));
    const until_ms = this.clock.nowMs() + this.sessionMs;
    const own = [...this.sessions].filter(([, session]) => session.key === key);
    for (const [oldest] of own.slice(0, Math.max(0, own.length + 1 - MAX_SESSIONS_PER_KEY))) this.sessions.delete(oldest);
    this.sessions.set(token, { key, role, until_ms });
    this.answered.set(nonce, { token, until_ms: until });
    this.opened += 1;
    return { token, expires_at_ms: until_ms };
  }

  /**
   * Lets a key in by an invitation, as what the invitation is for. The token comes first: one that is not good costs a hash and a
   * look at a list, and only its holder is told more of it than that.
   */
  private join(raw: unknown): { let_in: true } {
    const { key, token, sig, proof } = parseWire(JoinBody, 'join', raw);
    const id = invitationId(token);
    const refusal = this.invitations === null ? 'this node gives no invitations' : this.invitations.refusal(id, key);
    if (refusal !== null) {
      this.node.conduct.refused();
      throw new NectaryError('forbidden', refusal);
    }
    if (!this.isSigned(key, sig, (origin) => joinInput(token, origin))) throw this.wrongSignature('join');
    this.invitations!.use(id, key, proof ?? null);
    return { let_in: true };
  }

  /** For this node, at any of the addresses it is known by. */
  private isSigned(key: KeyId, sig: string, input: (origin: string) => Uint8Array): boolean {
    const signature = fromBase64Url(sig);
    return signature !== null && [...this.origins].some((origin) => verify(key, input(origin), signature));
  }

  private wrongSignature(what: string): NectaryError {
    this.node.conduct.refused();
    return new NectaryError(
      'bad_signature',
      `the ${what} signature does not verify: made with another key, by another version of nectary, or for another address than ${[...this.origins].join(', ')} (--public-url adds one)`,
    );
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
    this.known.set(req, session.key);
    this.node.conduct.heard(session.key, session.role);
    this.countCall(session.key);
    return session;
  }

  private countCall(key: KeyId): void {
    const now = this.clock.nowMs();
    const known = this.calls.get(key);
    const minute = known === undefined || now - known.from_ms >= MINUTE_MS ? { from_ms: now, count: 0 } : known;
    minute.count += 1;
    this.calls.set(key, minute);
    if (minute.count <= this.maxCallsPerMinute) return;
    throw new NectaryError('rate_limited', `this key made more than ${this.maxCallsPerMinute} calls in a minute`, {
      retryAfterS: Math.max(1, Math.ceil((minute.from_ms + MINUTE_MS - now) / 1000)),
    });
  }

  /** As `mustBeAdmitted`, for one that asks for a session: whoever runs the node is shown the key. */
  private mustBeLetIn(key: KeyId, role: Role, asked: Asked = {}): void {
    if (this.isAdmitted(key, role)) return;
    if (this.invitedOnly) {
      this.node.conduct.refused();
      throw new NectaryError('forbidden', `this key is not admitted as a ${role}, and this node lets in by invitation only`, { details: { invited_only: true } });
    }
    this.node.conduct.turnAway(key, role, asked);
    this.mustBeAdmitted(key, role);
  }

  private mustBeAdmitted(key: KeyId, role: Role): void {
    if (!this.isAdmitted(key, role)) throw new NectaryError('forbidden', `this key is not admitted as a ${role}`);
  }

  private isAdmitted(key: KeyId, role: Role): boolean {
    return (role === 'queen' ? this.queens : this.workers).has(key);
  }

  private forgetOld(): void {
    const now = this.clock.nowMs();
    for (const [token, session] of this.sessions) if (session.until_ms <= now) this.sessions.delete(token);
    for (const [nonce, { token, until_ms }] of this.answered) if (until_ms <= now && !this.sessions.has(token)) this.answered.delete(nonce);
  }

  private mark(key: KeyId, role: Role, id: string, untilMs: number): Uint8Array {
    return new Uint8Array(createHmac('sha256', this.challengeKey).update(`${role}\n${key}\n${id}\n${untilMs}`).digest());
  }

  /** Until when a challenge this node gave to that key and role is good; null when it gave no such one. */
  private challengeUntil(key: KeyId, role: Role, nonce: string): number | null {
    const [id = '', until = '', mark = '', ...rest] = nonce.split('.');
    const given = fromBase64Url(mark);
    if (rest.length > 0 || !/^\d{1,15}$/.test(until) || given === null || given.length !== 32) return null;
    return timingSafeEqual(given, this.mark(key, role, id, Number(until))) ? Number(until) : null;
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
        role: 'queen',
        handle: async ({ session, body }) => ({ json: jobs().submit(ownEnvelope(session, await body())) }),
      },
      {
        method: 'POST',
        path: new RegExp(`^/v1/jobs/${id}/followups$`),
        role: 'queen',
        handle: async ({ session, params, body }) => ({ json: jobs().followup(ownEnvelope(session, await body(), params[0])) }),
      },
      {
        method: 'POST',
        path: new RegExp(`^/v1/jobs/${id}/cancel$`),
        role: 'queen',
        handle: async ({ session, params, body }) => ({ json: jobs().cancel(ownEnvelope(session, await body(), params[0])) }),
      },
      {
        method: 'POST',
        path: new RegExp(`^/v1/jobs/${id}/close$`),
        role: 'queen',
        handle: ({ session, params }) => ({ json: jobs().close(session.key, params[0]!) }),
      },
      {
        method: 'GET',
        path: new RegExp(`^/v1/jobs/${id}$`),
        role: 'queen',
        handle: ({ session, params }) => ({ json: jobs().status(session.key, params[0]!) }),
      },
      {
        method: 'GET',
        path: new RegExp(`^/v1/jobs/${id}/results$`),
        role: 'queen',
        handle: ({ session, params }) => ({ json: jobs().results(session.key, params[0]!) }),
      },
      {
        method: 'GET',
        path: /^\/v1\/events$/,
        role: 'queen',
        handle: async ({ session, query }) => {
          const cursor = wholeNumber(query.get('cursor') ?? '0', 'cursor');
          const waitMs = Math.round(seconds(query.get('wait_s') ?? '0') * 1000);
          const events = await this.park(this.node.feed.events(session.key, cursor, waitMs));
          // It may have waited a while: the key could have been taken out meanwhile.
          this.mustBeAdmitted(session.key, session.role);
          return { json: events };
        },
      },
      {
        method: 'GET',
        path: /^\/v1\/workers$/,
        role: 'queen',
        handle: ({ session }) => ({ json: jobs().workers(session.key) }),
      },
      {
        method: 'GET',
        path: /^\/v1\/joined$/,
        role: 'queen',
        handle: ({ session }) => ({ json: this.invitations?.joined(session.key) ?? [] }),
      },
      {
        method: 'POST',
        path: /^\/v1\/invitations$/,
        role: 'queen',
        handle: async ({ session, body }) => {
          const { name, ...asked } = parseWire(InvitationBody, 'invitation', await body());
          if (this.invitations === null) throw new NectaryError('forbidden', 'this node gives no invitations');
          this.invitations.give({ ...asked, queen: session.key, ...(name === undefined ? {} : { name }) });
          return { json: { given: true } };
        },
      },
      {
        // For whoever sends work to write the line of a machine that is to lend itself.
        method: 'GET',
        path: /^\/v1\/install$/,
        role: 'queen',
        handle: () => {
          if (this.install === null) throw new NectaryError('not_found', 'this node hands out no program');
          return { json: { pins: this.install.pins, keeps: this.install.keep !== undefined } };
        },
      },
      {
        // Her own program and its script, for the machines that join by a line of hers: the line names them by their sum,
        // so the node hands on what she gave or nothing.
        method: 'PUT',
        path: new RegExp(`^/v1/install/${id}$`),
        role: 'queen',
        handle: async ({ params, bytes }) => {
          const sha256 = blobHash(params[0]!);
          if (this.install?.keep === undefined) throw new NectaryError('not_found', 'this node hands out no program but its own');
          const given = await bytes(MAX_INSTALL_BYTES);
          if (sha256Hex(given) !== sha256) throw new NectaryError('hash_mismatch', 'the bytes do not match their SHA-256', { details: { sha256 } });
          this.install.keep(sha256, given);
          return { none: true };
        },
      },
      {
        // For a worker to find whom its owner said it is to work for. The names are the node's word: the worker's owner checks the key.
        method: 'GET',
        path: /^\/v1\/queens$/,
        role: 'worker',
        handle: () => ({ json: [...this.queens].map((key) => ({ key, ...(this.names[key] === undefined ? {} : { name: this.names[key] }) })) }),
      },
      {
        // For the owner of a worker: the jobs that wait for hosts or an image it does not give, and whose they are.
        method: 'GET',
        path: /^\/v1\/asks$/,
        role: 'worker',
        handle: ({ session }) => ({ json: leases().asks(session.key).map((ask) => ({ ...ask, ...(this.names[ask.queen] === undefined ? {} : { queen_name: this.names[ask.queen] }) })) }),
      },
      {
        method: 'PUT',
        path: new RegExp(`^/v1/blobs/${id}$`),
        role: 'any',
        handle: async ({ session, params, query, into }) => {
          const sha256 = blobHash(params[0]!);
          await into(session.role === 'queen' ? jobs().receiveBlob(session.key, sha256) : leases().receiveBlob(session.key, queenOf(query), sha256));
          return { none: true };
        },
      },
      {
        method: 'GET',
        path: new RegExp(`^/v1/blobs/${id}$`),
        role: 'any',
        handle: ({ session, params, query }) => {
          const sha256 = blobHash(params[0]!);
          return { blob: session.role === 'queen' ? jobs().openBlob(session.key, sha256) : leases().openBlob(session.key, queenOf(query), sha256) };
        },
      },
      {
        method: 'POST',
        path: /^\/v1\/claims$/,
        role: 'worker',
        handle: async ({ session, body, gone }) => {
          const { claim_id, offer, wait_s } = parseWire(ClaimBody, 'claim', await body());
          const reply = await this.park(this.node.claims.claim(session.key, claim_id as string, offer as never, Math.round(wait_s * 1000), gone));
          this.mustBeAdmitted(session.key, session.role);
          return { json: reply };
        },
      },
      {
        method: 'POST',
        path: new RegExp(`^/v1/leases/${id}/heartbeat$`),
        role: 'worker',
        handle: async ({ session, params, body }) => ({ json: leases().heartbeat(session.key, params[0]!, (await body()) as never) }),
      },
      {
        method: 'POST',
        path: new RegExp(`^/v1/leases/${id}/result$`),
        role: 'worker',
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
 * The envelope a queen sends must be its own: signed by the session's key and, for a call on a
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

function queenOf(query: URLSearchParams): KeyId {
  const queen = query.get('queen');
  if (!isKeyId(queen)) throw new NectaryError('bad_request', 'a worker names the queen a blob is of: ?queen=<key id>');
  return queen;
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

/** A part of a path as it was before it was written into a URL. */
function decoded(part: string): string {
  try {
    return decodeURIComponent(part);
  } catch {
    throw new NectaryError('bad_request', 'the path is not written as a URL is');
  }
}

async function readInto(req: IncomingMessage, limit: number, intake: BlobIntake): Promise<void> {
  const tooLarge = () => new NectaryError('too_large', 'the body is over the limit', { details: { limit } });
  let size = 0;
  // The network brings small chunks: stored one by one they would be a write to disk each.
  let held: Buffer[] = [];
  let waiting = 0;
  const flush = (): void => {
    intake.write(Buffer.concat(held));
    held = [];
    waiting = 0;
  };
  try {
    if (Number(req.headers['content-length'] ?? 0) > limit) throw tooLarge();
    // Left open on a refusal: the answer still has to go out on this line.
    for await (const chunk of req.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
      size += chunk.length;
      if (size > limit) throw tooLarge();
      held.push(chunk);
      waiting += chunk.length;
      if (waiting >= PIECE_BYTES) flush();
    }
    if (waiting > 0) flush();
    if (!req.complete) throw new NectaryError('bad_request', 'the body was cut short');
    intake.finish();
  } finally {
    intake.drop();
  }
}

/** As fast as the other side takes it. A blob that cannot be read to its end cuts the line, never ends it short. */
async function sendBlob(res: ServerResponse, blob: Pieces): Promise<void> {
  res.writeHead(200, { 'content-length': blob.size, 'content-type': 'application/octet-stream' });
  try {
    for (const piece of blob.read()) {
      if (res.destroyed) return;
      if (!res.write(piece)) await once(res);
    }
    res.end();
  } catch {
    res.destroy();
  }
}

function once(res: ServerResponse): Promise<void> {
  return new Promise((resolve) => {
    const go = (): void => {
      res.off('drain', go);
      res.off('close', go);
      resolve();
    };
    res.on('drain', go);
    res.on('close', go);
  });
}
