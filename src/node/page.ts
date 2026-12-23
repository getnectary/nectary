// The node's second listener: a page for whoever runs it, and the JSON behind that page. On loopback only,
// apart from the listener donors and bridges use, so that a fault here is not one on the internet. From
// another machine it is reached through SSH, never through the proxy in front of the node. In a container it
// listens on all of the container's own network, to be published on the loopback of the machine: the rest holds.
//
// It listens to this machine, but not to everyone on it: all but the empty page needs the token. A browser
// is this machine too, and any site it has open can call loopback: so a call must name loopback as the
// host it is for (a site can point its own name here) and, when it says where it comes from, be from the page.

import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { z } from 'zod';
import { asNectaryError, ERROR_CODES, errorToWire, isKeyId, NectaryError, utf8, type KeyId } from '../protocol/index.ts';
import { parseJson, readBody, send, target } from './http-common.ts';
import { isLoopback } from './loopback.ts';
import { parseWire } from './wire.ts';

const MAX_BODY_BYTES = 4 * 1024;
const BODY_MS = 10_000;
const MAX_CONNECTIONS = 50;

const ChangeSchema = z.object({ action: z.enum(['let_in', 'block']), role: z.enum(['project', 'donor']), key: z.custom<KeyId>(isKeyId, 'not a key id') });
/** Lets a key in, or takes it out. */
export type KeyChange = z.infer<typeof ChangeSchema>;

/** The longest an invitation may be good for. */
export const MAX_INVITATION_MS = 30 * 24 * 3_600_000;
const InviteSchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('give'),
    /** `invitationId` of the token, which stays with who gives it. Sent twice, it is one invitation. */
    id: z.string().regex(/^[0-9a-f]{64}$/),
    project: z.custom<KeyId>(isKeyId, 'not a key id'),
    for_ms: z.number().int().min(1).max(MAX_INVITATION_MS),
  }),
  z.object({ action: z.literal('take_back'), id: z.string().regex(/^[0-9a-f]{64}$/) }),
]);
/** Gives an invitation for one machine, or takes back one not used yet. */
export type InvitationChange = z.infer<typeof InviteSchema>;

export interface PageOptions {
  /** One file of HTML, its style and its script inside: nothing else is loaded. */
  html: string;
  token: string;
  /** What the page shows, as JSON. */
  state: () => unknown;
  /** True when it changed something: the same change twice is no fault. */
  change: (change: KeyChange) => boolean;
  invite: (change: InvitationChange) => boolean;
  /** What it listens on is a container's own network, and may be any address of it. */
  inContainer?: boolean;
}

export class PageServer {
  private readonly options: PageOptions;
  private readonly headers: Record<string, string>;
  private server: Server | null = null;

  constructor(options: PageOptions) {
    this.options = options;
    this.headers = {
      'cache-control': 'no-store',
      'content-security-policy': policyFor(options.html),
      'cross-origin-resource-policy': 'same-origin',
      'referrer-policy': 'no-referrer',
      'x-content-type-options': 'nosniff',
    };
  }

  /** Starts listening; resolves with the page's URL. Port 0 takes a free one. */
  async listen(port = 0, host = '127.0.0.1'): Promise<string> {
    if (!isLoopback(host) && this.options.inContainer !== true) throw new Error(`the page is for this machine only, not for ${host}: reach it through SSH`);
    const server = createServer({ headersTimeout: BODY_MS, requestTimeout: BODY_MS }, (req, res) => void this.handle(req, res));
    server.maxConnections = MAX_CONNECTIONS;
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host.replace(/^\[|\]$/g, ''), () => {
        server.off('error', reject);
        resolve();
      });
    });
    this.server = server;
    // Where it is from inside the container, and from its machine when it is published under the same port.
    return `http://${isLoopback(host) ? host : '127.0.0.1'}:${(server.address() as AddressInfo).port}`;
  }

  async close(): Promise<void> {
    const server = this.server;
    if (server === null) return;
    this.server = null;
    const closed = new Promise<void>((resolve) => server.close(() => resolve()));
    server.closeAllConnections();
    await closed;
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const { type, body } = await this.answer(req);
      send(res, 200, type, utf8(body), this.headers);
    } catch (thrown) {
      // Told in full, unlike on the other listener: who has the token runs the node.
      const error = asNectaryError(thrown);
      send(res, ERROR_CODES[error.code].http, 'application/json', utf8(JSON.stringify(errorToWire(error))), this.headers);
    }
    if (!req.complete) req.destroy();
  }

  private async answer(req: IncomingMessage): Promise<{ type: string; body: string }> {
    mustBeFromHere(req);
    const call = `${req.method ?? ''} ${target(req.url ?? '/').pathname}`;
    if (call === 'GET /') return { type: 'text/html; charset=utf-8', body: this.options.html };
    this.mustHaveToken(req);
    if (call === 'GET /state') return json(this.options.state());
    if (call === 'POST /keys') {
      const change = parseWire(ChangeSchema, 'change', parseJson(await readBody(req, MAX_BODY_BYTES, BODY_MS)));
      return json({ changed: this.options.change(change) });
    }
    if (call === 'POST /invitations') {
      const change = parseWire(InviteSchema, 'invitation', parseJson(await readBody(req, MAX_BODY_BYTES, BODY_MS)));
      return json({ changed: this.options.invite(change) });
    }
    throw new NectaryError('not_found', `nothing at ${call}`);
  }

  private mustHaveToken(req: IncomingMessage): void {
    const given = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1] ?? '';
    // Of equal length whatever was given, so that the time it takes says nothing.
    if (!timingSafeEqual(digest(given), digest(this.options.token))) {
      throw new NectaryError('unauthenticated', 'the token is wrong or missing: nectary node page prints the address that carries it');
    }
  }
}

const json = (value: unknown): { type: string; body: string } => ({ type: 'application/json', body: JSON.stringify(value) });

const digest = (text: string): Buffer => createHash('sha256').update(text).digest();

function mustBeFromHere(req: IncomingMessage): void {
  const { host = '', origin } = req.headers;
  // Any port: through SSH the page is at the port of the other end.
  if (!URL.canParse(`http://${host}`) || !isLoopback(new URL(`http://${host}`).hostname)) {
    throw new NectaryError('forbidden', 'the page answers to 127.0.0.1 and localhost only');
  }
  if (origin !== undefined && origin !== `http://${host}`) throw new NectaryError('forbidden', 'the page takes no call from another site');
}

/** The browser runs the one script and the one style of the page, by their hash, and nothing a text brings in. */
function policyFor(html: string): string {
  const hashOf = (tag: string): string => {
    const inside = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(html)?.[1];
    return inside === undefined ? "'none'" : `'sha256-${digest(inside).toString('base64')}'`;
  };
  return `default-src 'none'; script-src ${hashOf('script')}; style-src ${hashOf('style')}; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;
}
