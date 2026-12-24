// Calls to a node over HTTP, for the donor and the bridge alike. A session that ran out is this
// file's business and nobody else's: on `unauthenticated` it opens a new one and sends the call
// again, so the loops above never see that code and never take it for the end of their work.

import { errorFromWire, NectaryError, toBase64Url, type Envelope, type KeyId, type KeyPair } from '../protocol/index.ts';
import { DEFAULT_MAX_BLOB_BYTES, isLoopback, joinInput, PIECE_BYTES, piecesOf, sessionInput, type Arriving, type Beat, type Body, type ClaimReply, type HeartbeatAnswer, type Offer, type ResultAnswer, type Role } from '../node/index.ts';
import { NoReply, type NodeLink } from './link.ts';
import { pinnedFetch, readAddress } from './pinned-fetch.ts';

export type Fetch = (url: string, init: RequestInit) => Promise<Response>;

export interface HttpSessionOptions {
  /** Where the node is: `https://node.example`, `http://127.0.0.1:7070`, or `https://192.168.1.5:7443#<key>` for one that made its own certificate. */
  url: string;
  key: KeyPair;
  role: Role;
  /** For tests: a fetch that counts or delays. The global one otherwise. */
  fetch?: Fetch;
  /**
   * How long a call may take, beyond what it asks the node to wait, before it counts as no reply. A
   * blob may take any time: for it, this is how long its line may say nothing.
   */
  timeoutMs?: number;
  /** Most bytes a blob may have; a longer reply is not read. Default: the node's own limit. */
  maxBlobBytes?: number;
  /** Told to whoever runs the node while this key is not let in: what it is called, and for a donor whom it is to work for. */
  asks?: { name?: string; for?: string };
}

export interface Request {
  method: 'GET' | 'POST' | 'PUT';
  path: string;
  json?: unknown;
  /** A blob to send. */
  body?: Body;
  /** The reply is a blob, read as it comes. */
  blob?: boolean;
  /** How long the node may hold the call on purpose (a long poll). */
  holdMs?: number;
  /** Hangs up: the call ends with no reply. Not for a blob. */
  cut?: AbortSignal;
}

export const DEFAULT_CALL_TIMEOUT_MS = 30_000;
/**
 * Most bytes of a JSON reply. Far over what the node takes in one body: the results of a job come in
 * one answer, one signed envelope for each attempt and follow-up.
 */
export const MAX_REPLY_JSON_BYTES = 16 * 1024 * 1024;

export class HttpSession {
  private readonly url: string;
  private readonly key: KeyPair;
  private readonly role: Role;
  private readonly fetch: Fetch;
  private readonly asks: { name?: string; for?: string };
  private readonly timeoutMs: number;
  private readonly maxBlobBytes: number;
  /** The session being opened or in use; shared, so calls that start together open one. */
  private token: Promise<string> | null = null;
  /** How many sessions this client opened: a test reads it to see a renewal happen. */
  opened = 0;

  constructor(options: HttpSessionOptions) {
    const { url, pin } = readAddress(options.url);
    const { protocol, hostname } = new URL(url);
    if (protocol !== 'https:' && !(protocol === 'http:' && isLoopback(hostname))) {
      throw new NectaryError('bad_request', `${options.url}: a node on another machine is reached over https only: plain http would show the session and the files to the network`);
    }
    this.url = url;
    this.key = options.key;
    this.role = options.role;
    this.asks = options.asks ?? {};
    this.fetch = options.fetch ?? (pin === null ? (to, init) => globalThis.fetch(to, init) : pinnedFetch(pin));
    this.timeoutMs = options.timeoutMs ?? DEFAULT_CALL_TIMEOUT_MS;
    this.maxBlobBytes = options.maxBlobBytes ?? DEFAULT_MAX_BLOB_BYTES;
  }

  get keyId(): KeyId {
    return this.key.id;
  }

  /** The reply body: parsed JSON, the blob as it comes, or nothing for a 204. */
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

  /** Has this key let in to the node by an invitation: before any session, and safe to repeat. */
  async join(token: string, proof?: string): Promise<void> {
    const sig = toBase64Url(this.key.sign(joinInput(token, new URL(this.url).origin)));
    await this.send({ method: 'POST', path: '/v1/auth/join', json: { key: this.key.id, token, sig, ...(proof === undefined ? {} : { proof }) } }, null);
  }

  /** The blob at `path`, read as it comes. */
  async download(path: string): Promise<Arriving> {
    const answer = await this.call({ method: 'GET', path, blob: true });
    if (answer === null || typeof answer !== 'object' || !(Symbol.asyncIterator in answer)) throw new NoReply('the node answered a blob with no bytes');
    return answer as AsyncIterable<Uint8Array>;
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
    const { nonce } = (await this.send({ method: 'POST', path: '/v1/auth/challenge', json: { key: this.key.id, role: this.role, ...this.asks } }, null)) as {
      nonce: string;
    };
    const sig = toBase64Url(this.key.sign(sessionInput(this.role, nonce, new URL(this.url).origin)));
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
    let body: string | ReadableStream<Uint8Array> | undefined;
    const line = new Line(this.timeoutMs);
    if (request.json !== undefined) {
      headers['content-type'] = 'application/json';
      body = JSON.stringify(request.json);
    } else if (request.body !== undefined) {
      headers['content-type'] = 'application/octet-stream';
      body = upload(request.body, line);
    }
    const isBlob = request.body !== undefined || request.blob === true;
    let response: Response;
    let bytes: Uint8Array;
    try {
      response = await this.fetch(this.url + request.path, {
        method: request.method,
        headers,
        // The node never redirects: whoever does is not the node, and must not get the token.
        redirect: 'error',
        body: body as BodyInit | undefined,
        ...(body instanceof ReadableStream ? { duplex: 'half' } : {}),
        signal: isBlob ? line.signal : AbortSignal.any([AbortSignal.timeout(this.timeoutMs + (request.holdMs ?? 0)), ...(request.cut === undefined ? [] : [request.cut])]),
      } as RequestInit);
      if (request.blob === true && response.ok && isOctets(response)) return download(response, this.maxBlobBytes, line);
      bytes = await readReply(response, MAX_REPLY_JSON_BYTES);
      line.end();
    } catch (thrown) {
      line.end();
      throw new NoReply(`no reply from the node: ${thrown instanceof Error ? thrown.message : String(thrown)}`);
    }
    const type = response.headers.get('content-type') ?? '';
    if (response.ok) {
      if (response.status === 204) return undefined;
      return parse(bytes);
    }
    // Something between us and the node (a proxy, a load balancer) answered, not the node.
    if (!type.startsWith('application/json')) throw new NoReply(`HTTP ${response.status} without an error body`);
    throw errorFromWire(safeParse(bytes));
  }
}

/** The line a blob goes over: given up once it says nothing for `silentMs`, however long the blob takes. */
class Line {
  private readonly control = new AbortController();
  private readonly silentMs: number;
  private timer: AbortSignal | null = null;
  private quietBytes = 0;

  constructor(silentMs: number) {
    this.silentMs = silentMs;
  }

  get signal(): AbortSignal {
    this.wait();
    return this.control.signal;
  }

  /** Not a new timer for each chunk: a blob has many thousands. */
  moved(bytes: number): void {
    this.quietBytes += bytes;
    if (this.quietBytes >= PIECE_BYTES) this.wait();
  }

  end(): void {
    this.timer = null;
    this.control.abort();
  }

  private wait(): void {
    this.quietBytes = 0;
    const timer = AbortSignal.timeout(this.silentMs);
    this.timer = timer;
    timer.addEventListener('abort', () => {
      if (this.timer === timer) this.control.abort(new Error(`the line said nothing for ${this.silentMs} ms`));
    });
  }
}

/** Read from its source only as fast as the network takes it. */
function upload(body: Body, line: Line): ReadableStream<Uint8Array> {
  const pieces = piecesOf(body);
  return new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        const next = pieces.next();
        if (next.done === true) return controller.close();
        line.moved(next.value.length);
        // A copy: what is sent may be handed over for good, and a repeat reads the source again.
        controller.enqueue(new Uint8Array(next.value));
      },
      cancel() {
        pieces.return(undefined);
      },
    },
    { highWaterMark: 0 },
  );
}

function isOctets(response: Response): boolean {
  return (response.headers.get('content-type') ?? '').startsWith('application/octet-stream');
}

/** Given up as soon as it is over `limit`; a line cut before the end is no reply, not a shorter blob. */
async function* download(response: Response, limit: number, line: Line): AsyncGenerator<Uint8Array> {
  let size = 0;
  try {
    if (response.body === null) return;
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > limit) throw new Error(`the blob is over ${limit} bytes`);
      line.moved(chunk.length);
      yield chunk;
    }
  } catch (thrown) {
    throw new NoReply(`the blob did not come whole: ${thrown instanceof Error ? thrown.message : String(thrown)}`);
  } finally {
    line.end();
  }
}

/** The body, given up as soon as it is over `limit`: whoever answers must not fill our memory. */
async function readReply(response: Response, limit: number): Promise<Uint8Array> {
  if (response.body === null) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let size = 0;
  // Leaving the loop by a throw cancels the stream, and with it the connection.
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > limit) throw new Error(`the reply is over ${limit} bytes`);
    chunks.push(chunk);
  }
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.length;
  }
  return bytes;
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

  async claim(claimId: string, offer: Offer, waitMs = 0, cut?: AbortSignal): Promise<ClaimReply> {
    const json = { claim_id: claimId, offer, ...(waitMs > 0 ? { wait_s: waitMs / 1000 } : {}) };
    return (await this.http.call({ method: 'POST', path: '/v1/claims', json, holdMs: waitMs, ...(cut === undefined ? {} : { cut }) })) as ClaimReply;
  }

  async heartbeat(leaseId: string, beat: Beat): Promise<HeartbeatAnswer> {
    return (await this.http.call({ method: 'POST', path: `/v1/leases/${encodeURIComponent(leaseId)}/heartbeat`, json: beat })) as HeartbeatAnswer;
  }

  async putBlob(project: KeyId, sha256: string, body: Body): Promise<void> {
    await this.http.call({ method: 'PUT', path: `/v1/blobs/${encodeURIComponent(sha256)}?project=${encodeURIComponent(project)}`, body });
  }

  getBlob(project: KeyId, sha256: string): Promise<Arriving> {
    return this.http.download(`/v1/blobs/${encodeURIComponent(sha256)}?project=${encodeURIComponent(project)}`);
  }

  async result(leaseId: string, envelope: Envelope): Promise<ResultAnswer> {
    return (await this.http.call({ method: 'POST', path: `/v1/leases/${encodeURIComponent(leaseId)}/result`, json: envelope })) as ResultAnswer;
  }
}
