// Where an agent CLI in a container finds its provider. It runs in the worker's process and holds the
// worker's credential, which never enters the container: the CLI is given a token made for its run, and
// a request that carries it goes on to the provider with the real credential in its place.
//
// It forwards to one provider and nowhere else, whatever the request names.

import { timingSafeEqual } from 'node:crypto';
import { request as httpRequest, type ClientRequest, type IncomingMessage, type OutgoingHttpHeaders, type ServerResponse } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { pipeline } from 'node:stream';
import { withoutHop } from './headers.ts';

export interface CredentialProxyOptions {
  /** The provider's base URL: every request goes under its path. */
  provider: string;
  /** What the provider knows the worker by. */
  credential: string;
  /** What the run is given instead. */
  token: string;
}

/** Where providers take a key. The real one goes back in the header the run's token came in. */
const KEY_HEADERS = ['x-api-key', 'api-key', 'x-goog-api-key'];
/** Of the caller's, never passed on. */
const DROPPED = ['authorization', 'cookie', ...KEY_HEADERS];
const LOOPBACK = /^(127\.0\.0\.1|localhost)(:\d+)?$/i;

export class CredentialProxy {
  private readonly provider: URL;
  private readonly credential: string;
  private readonly token: string;
  private readonly open = new Set<ClientRequest>();
  private closed = false;

  constructor(options: CredentialProxyOptions) {
    this.provider = new URL(options.provider);
    this.credential = options.credential;
    this.token = options.token;
  }

  /** One request of the run's, in the form a server gets it: a path, not a whole URL. */
  handle(req: IncomingMessage, res: ServerResponse): void {
    const refuse = (status: number, why: string): void => {
      res.writeHead(status, { 'content-type': 'text/plain', connection: 'close' });
      res.end(`nectary: ${why}\n`);
    };
    if (!LOOPBACK.test(req.headers.host ?? '')) return refuse(403, 'only the provider is reached from here');
    const auth = this.authFor(req);
    if (auth === null) return refuse(401, 'not the token of a run in progress');
    // Codex asks for a WebSocket first; told this, it goes on over plain requests.
    if (req.headers.upgrade !== undefined) return refuse(426, 'plain requests only');
    const path = req.url ?? '';
    if (!path.startsWith('/') || !URL.canParse(`http://provider${path}`)) return refuse(400, 'not a path');
    // Parsed for its `..`: nothing leaves the provider's own path.
    const asked = new URL(`http://provider${path}`);
    const headers: OutgoingHttpHeaders = {
      ...Object.fromEntries(Object.entries(withoutHop(req.headers)).filter(([name]) => !DROPPED.includes(name))),
      ...auth,
      host: this.provider.host,
    };
    if (req.headers['transfer-encoding'] !== undefined) headers['transfer-encoding'] = 'chunked';
    const { protocol, hostname, port, pathname } = this.provider;
    const onward = (protocol === 'https:' ? httpsRequest : httpRequest)({
      // An IPv6 address is written in brackets in a URL and without them here.
      hostname: hostname.replace(/^\[|\]$/g, ''),
      port: port === '' ? undefined : Number(port),
      method: req.method,
      path: `${pathname.replace(/\/$/, '')}${asked.pathname}${asked.search}`,
      headers,
    });
    this.open.add(onward);
    onward.on('close', () => this.open.delete(onward));
    onward.on('response', (reply) => {
      res.writeHead(reply.statusCode ?? 502, withoutHop(reply.headers));
      pipeline(reply, res, () => onward.destroy());
    });
    onward.on('error', (error) => {
      if (res.headersSent) res.destroy();
      else refuse(502, `the provider: ${error.message}`);
    });
    res.on('close', () => onward.destroy());
    req.pipe(onward);
  }

  /** The run is over: its token opens nothing, and what was on its way is cut. */
  close(): void {
    this.closed = true;
    for (const onward of [...this.open]) onward.destroy();
  }

  private authFor(req: IncomingMessage): OutgoingHttpHeaders | null {
    if (this.closed) return null;
    const bearer = /^bearer (.+)$/i.exec(req.headers.authorization ?? '')?.[1];
    if (bearer !== undefined && this.isToken(bearer)) return { authorization: `Bearer ${this.credential}` };
    const header = KEY_HEADERS.find((name) => typeof req.headers[name] === 'string' && this.isToken(req.headers[name] as string));
    return header === undefined ? null : { [header]: this.credential };
  }

  private isToken(given: string): boolean {
    const [a, b] = [Buffer.from(given), Buffer.from(this.token)];
    return a.length === b.length && timingSafeEqual(a, b);
  }
}
