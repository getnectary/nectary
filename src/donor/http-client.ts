// Calls to a node over HTTP, for the donor and the bridge alike. A session that ran out is this
// file's business and nobody else's: on `unauthenticated` it opens a new one and sends the call
// again, so the loops above never see that code and never take it for the end of their work.

import { errorFromWire, NectaryError, toBase64Url, type Envelope, type KeyId, type KeyPair } from '../protocol/index.ts';
import { isLoopback, sessionInput, type Beat, type ClaimReply, type HeartbeatAnswer, type Offer, type ResultAnswer, type Role } from '../node/index.ts';
import { NoReply, type NodeLink } from './link.ts';

export type Fetch = (url: string, init: RequestInit) => Promise<Response>;

export interface HttpSessionOptions {
  /** Base URL of the node, e.g. `https://node.example` or `http://127.0.0.1:7070`. */
  url: string;
  key: KeyPair;
  role: Role;
  /** For tests: a fetch that counts or delays. The global one otherwise. */
  fetch?: Fetch;
  /** How long a call may take, beyond what it asks the node to wait, before it counts as no reply. */
  timeoutMs?: number;
}

export interface Request {
  method: 'GET' | 'POST' | 'PUT';
  path: string;
  json?: unknown;
  bytes?: Uint8Array;
  /** How long the node may hold the call on purpose (a long poll). */
  holdMs?: number;
}

export const DEFAULT_CALL_TIMEOUT_MS = 30_000;

export class HttpSession {
  private readonly url: string;
  private readonly key: KeyPair;
  private readonly role: Role;
  private readonly fetch: Fetch;
  private readonly timeoutMs: number;
  /** The session being opened or in use; shared, so calls that start together open one. */
  private token: Promise<string> | null = null;
  /** How many sessions this client opened: a test reads it to see a renewal happen. */
  opened = 0;

  constructor(options: HttpSessionOptions) {
    const { protocol, hostname } = new URL(options.url);
    if (protocol !== 'https:' && !(protocol === 'http:' && isLoopback(hostname))) {
      throw new NectaryError('bad_request', `${options.url}: a node on another machine is reached over https only: plain http would show the session and the files to the network`);
    }
    this.url = options.url.replace(/\/+$/, '');
    this.key = options.key;
    this.role = options.role;
    this.fetch = options.fetch ?? ((url, init) => globalThis.fetch(url, init));
    this.timeoutMs = options.timeoutMs ?? DEFAULT_CALL_TIMEOUT_MS;
  }

  get keyId(): KeyId {
    return this.key.id;
  }

  /** The reply body: parsed JSON, raw bytes, or nothing for a 204. */
  async call(request: Request): Promise<unknown> {
    for (let renewed = false; ; renewed = true) {
      const pending = this.session();
      const token = await pending;
      try {
        return await this.send(request, token);
      } catch (thrown) {
        if (renewed || !(thrown instanceof NectaryError) || thrown.code !== 'unauthenticated') throw thrown;
        if (this.token === pending) this.token = null;
      }
    }
  }

  private session(): Promise<string> {
    if (this.token !== null) return this.token;
    const opening = this.open();
    this.token = opening;
    // A session that could not be opened is not kept: the next call tries again.
    opening.catch(() => {
      if (this.token === opening) this.token = null;
    });
    return opening;
  }

  private async open(): Promise<string> {
    const { nonce } = (await this.send({ method: 'POST', path: '/v1/auth/challenge', json: { key: this.key.id, role: this.role } }, null)) as {
      nonce: string;
    };
    const sig = toBase64Url(this.key.sign(sessionInput(this.role, nonce)));
    const { token } = (await this.send(
      { method: 'POST', path: '/v1/auth/session', json: { key: this.key.id, role: this.role, nonce, sig } },
      null,
    )) as { token: string };
    this.opened += 1;
    return token;
  }

  private async send(request: Request, token: string | null): Promise<unknown> {
    const headers: Record<string, string> = {};
    if (token !== null) headers.authorization = `Bearer ${token}`;
    let body: Uint8Array | string | undefined;
    if (request.json !== undefined) {
      headers['content-type'] = 'application/json';
      body = JSON.stringify(request.json);
    } else if (request.bytes !== undefined) {
      headers['content-type'] = 'application/octet-stream';
      body = request.bytes;
    }
    let response: Response;
    let bytes: Uint8Array;
    try {
      response = await this.fetch(this.url + request.path, {
        method: request.method,
        headers,
        // The node never redirects: whoever does is not the node, and must not get the token.
        redirect: 'error',
        body: body as BodyInit | undefined,
        signal: AbortSignal.timeout(this.timeoutMs + (request.holdMs ?? 0)),
      });
      bytes = new Uint8Array(await response.arrayBuffer());
    } catch (thrown) {
      throw new NoReply(`no reply from the node: ${thrown instanceof Error ? thrown.message : String(thrown)}`);
    }
    const type = response.headers.get('content-type') ?? '';
    if (response.ok) {
      if (response.status === 204) return undefined;
      if (type.startsWith('application/octet-stream')) return bytes;
      return parse(bytes);
    }
    // Something between us and the node (a proxy, a load balancer) answered, not the node.
    if (!type.startsWith('application/json')) throw new NoReply(`HTTP ${response.status} without an error body`);
    throw errorFromWire(safeParse(bytes));
  }
}

function parse(bytes: Uint8Array): unknown {
  const value = safeParse(bytes);
  if (value === undefined) throw new NoReply('the reply is not JSON');
  return value;
}

function safeParse(bytes: Uint8Array): unknown {
  try {
    return JSON.parse(Buffer.from(bytes).toString('utf8'));
  } catch {
    return undefined;
  }
}

/** A donor's link to a node over HTTP. */
export class HttpNodeLink implements NodeLink {
  private readonly http: HttpSession;

  constructor(options: Omit<HttpSessionOptions, 'role'>) {
    this.http = new HttpSession({ ...options, role: 'donor' });
  }

  get session(): HttpSession {
    return this.http;
  }

  async claim(claimId: string, offer: Offer): Promise<ClaimReply> {
    return (await this.http.call({ method: 'POST', path: '/v1/claims', json: { claim_id: claimId, offer } })) as ClaimReply;
  }

  async heartbeat(leaseId: string, beat: Beat): Promise<HeartbeatAnswer> {
    return (await this.http.call({ method: 'POST', path: `/v1/leases/${encodeURIComponent(leaseId)}/heartbeat`, json: beat })) as HeartbeatAnswer;
  }

  async putBlob(project: KeyId, sha256: string, bytes: Uint8Array): Promise<void> {
    await this.http.call({ method: 'PUT', path: `/v1/blobs/${encodeURIComponent(sha256)}?project=${encodeURIComponent(project)}`, bytes });
  }

  async getBlob(project: KeyId, sha256: string): Promise<Uint8Array> {
    const answer = await this.http.call({ method: 'GET', path: `/v1/blobs/${encodeURIComponent(sha256)}?project=${encodeURIComponent(project)}` });
    if (!(answer instanceof Uint8Array)) throw new NectaryError('internal', 'the node answered a blob with no bytes');
    return answer;
  }

  async result(leaseId: string, envelope: Envelope): Promise<ResultAnswer> {
    return (await this.http.call({ method: 'POST', path: `/v1/leases/${encodeURIComponent(leaseId)}/result`, json: envelope })) as ResultAnswer;
  }
}
