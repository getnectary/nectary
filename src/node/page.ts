// The node's second listener: a page for whoever runs it, and the JSON behind that page. On loopback only,
// apart from the listener donors and bridges use, so that a fault here is not one on the internet. The commands
// speak to the node through it. The same page, open to a network and with a password, is front-page.ts. In a container
// it may listen on all of the container's own network, to be published on the loopback of the machine: the rest holds.
//
// It listens to this machine, but not to everyone on it: all but the empty page needs the token. A browser
// is this machine too, and any site it has open can call loopback: so a call must name loopback as the
// host it is for (a site can point its own name here) and, when it says where it comes from, be from the page.

import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { z } from 'zod';
import { asNectaryError, ERROR_CODES, errorToWire, isKeyId, NectaryError, utf8, type KeyId } from '../protocol/index.ts';
import { closeServer, openServer, parseJson, readBody, send, target } from './http-common.ts';
import { MAX_INVITATION_MS, NAME } from './invitations.ts';
import { isLoopback } from './loopback.ts';
import type { Door } from './door.ts';
import type { Tickets } from './tickets.ts';
import { parseWire } from './wire.ts';

export const MAX_BODY_BYTES = 4 * 1024;
export const BODY_MS = 10_000;
export const MAX_CONNECTIONS = 50;

/** `name`: what a key that is let in is called from now on, if it has no name and no other key has that one. */
const ChangeSchema = z.object({ action: z.enum(['let_in', 'block']), role: z.enum(['project', 'donor']), key: z.custom<KeyId>(isKeyId, 'not a key id'), name: z.string().regex(NAME).optional() });
/** Lets a key in, or takes it out. */
export type KeyChange = z.infer<typeof ChangeSchema>;

const EnterSchema = z.object({ ticket: z.string().min(1).max(200) });

const InviteSchema = z.discriminatedUnion('action', [
  z
    .object({
      action: z.literal('give'),
      /** `invitationId` of the token, which stays with who gives it. Sent twice, it is one invitation. */
      id: z.string().regex(/^[0-9a-f]{64}$/),
      for_ms: z.number().int().min(1).max(MAX_INVITATION_MS),
      name: z.string().regex(NAME).optional(),
    })
    // One asked for a donor must not come out as one that lets a project in.
    .strict(),
  z.object({ action: z.literal('take_back'), id: z.string().regex(/^[0-9a-f]{64}$/) }),
]);
/** Gives an invitation that lets a project in, or takes back any that is not used yet. */
export type InvitationChange = z.infer<typeof InviteSchema>;

const AddressSchema = z.object({ url: z.string().min(1).max(300) }).strict();

/** What is asked of a node from its page, whichever way whoever asks came in. */
export interface NodeCalls {
  /** What the page shows, as JSON. */
  state: () => unknown;
  /** True when it changed something: the same change twice is no fault. */
  change: (change: KeyChange) => boolean;
  invite: (change: InvitationChange) => boolean;
  /** Where other machines are to reach the node, from now on. */
  address: (url: string) => boolean;
}

export async function answerNodeCall(calls: NodeCalls, call: string, body: () => Promise<unknown>): Promise<PageAnswer | undefined> {
  if (call === 'GET /state') return pageJson(calls.state());
  if (call === 'POST /keys') return pageJson({ changed: calls.change(parseWire(ChangeSchema, 'change', await body())) });
  if (call === 'POST /invitations') return pageJson({ changed: calls.invite(parseWire(InviteSchema, 'invitation', await body())) });
  if (call === 'POST /address') return pageJson({ changed: calls.address(parseWire(AddressSchema, 'address', await body()).url) });
  return undefined;
}

export interface PageOptions extends NodeCalls {
  /** Answers what is not of the node: undefined, neither is it of this. */
  more?: LocalPageOptions['call'];
  /** One file of HTML, its style and its script inside: nothing else is loaded. */
  html: string;
  token: string;
  tickets: Tickets;
  /** The page of the node that is open to its network, when it has one. */
  door: Door | null;
  /** What it listens on is a container's own network, and may be any address of it. */
  inContainer?: boolean;
}

/** What a call to a page is answered with: JSON, or the bytes of a file. */
export type PageAnswer = { type: string; body: string | Uint8Array };

/** A call that came with the token: what its address asks beyond the path, and its body as JSON. */
export interface PageAsk {
  query: URLSearchParams;
  body(): Promise<unknown>;
}

export interface LocalPageOptions {
  /** One file of HTML, its style and its script inside: nothing else is loaded. */
  html: string;
  token: string;
  /** Answers `call` ("GET /state"), which had the token; undefined: the page has no such call. */
  call: (call: string, ask: PageAsk) => Promise<PageAnswer | undefined>;
  /** Answers what may be asked with no token. */
  open?: (call: string) => PageAnswer | undefined;
  /** `POST /enter` gives the token for one of these. */
  tickets?: Tickets;
  /** What whoever has no token is told to do. */
  lost?: string;
  /** What it listens on is a container's own network, and may be any address of it. */
  inContainer?: boolean;
}

/** A page for whoever sits at this machine, and the calls behind it: loopback, a token, one file. */
export class LocalPage {
  private readonly options: LocalPageOptions;
  private readonly headers: Record<string, string>;
  private server: Server | null = null;

  constructor(options: LocalPageOptions) {
    this.options = options;
    this.headers = pageHeaders(options.html);
  }

  /** Starts listening; resolves with the page's URL. Port 0 takes a free one. */
  async listen(port = 0, host = '127.0.0.1'): Promise<string> {
    if (!isLoopback(host) && this.options.inContainer !== true) throw new Error(`the page is for this machine only, not for ${host}: reach it through SSH`);
    const server = createServer({ headersTimeout: BODY_MS, requestTimeout: BODY_MS }, (req, res) => void this.handle(req, res));
    server.maxConnections = MAX_CONNECTIONS;
    const at = await openServer(server, port, host);
    this.server = server;
    // Where it is from inside the container, and from its machine when it is published under the same port.
    return `http://${isLoopback(host) ? host : '127.0.0.1'}:${at}`;
  }

  async close(): Promise<void> {
    const server = this.server;
    if (server === null) return;
    this.server = null;
    await closeServer(server);
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const { type, body } = await this.answer(req);
      send(res, 200, type, typeof body === 'string' ? utf8(body) : body, this.headers);
    } catch (thrown) {
      // Told in full, unlike on the other listener: who has the token runs the node.
      const error = asNectaryError(thrown);
      send(res, ERROR_CODES[error.code].http, 'application/json', utf8(JSON.stringify(errorToWire(error))), this.headers);
    }
    if (!req.complete) req.destroy();
  }

  private async answer(req: IncomingMessage): Promise<PageAnswer> {
    mustBeFromHere(req);
    const { pathname, searchParams } = target(req.url ?? '/');
    const call = `${req.method ?? ''} ${pathname}`;
    const open = call === 'GET /' ? { type: 'text/html; charset=utf-8', body: this.options.html } : this.options.open?.(call);
    if (open !== undefined) return open;
    const body = async (): Promise<unknown> => parseJson(await readBody(req, MAX_BODY_BYTES, BODY_MS));
    if (call === 'POST /enter' && this.options.tickets !== undefined) {
      const { ticket } = parseWire(EnterSchema, 'ticket', await body());
      if (!this.options.tickets.take(ticket)) throw new NectaryError('unauthenticated', `that address was good once, and for two minutes: ${this.lost}`);
      return pageJson({ token: this.options.token });
    }
    this.mustHaveToken(req);
    const answer = await this.options.call(call, { query: searchParams, body });
    if (answer === undefined) throw new NectaryError('not_found', `nothing at ${call}`);
    return answer;
  }

  private get lost(): string {
    return this.options.lost ?? 'nectary node page prints the address that carries it';
  }

  private mustHaveToken(req: IncomingMessage): void {
    const given = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1] ?? '';
    // Of equal length whatever was given, so that the time it takes says nothing.
    if (!timingSafeEqual(digest(given), digest(this.options.token))) {
      throw new NectaryError('unauthenticated', `the token is wrong or missing: ${this.lost}`);
    }
  }
}

/**
 * The page of a node for this machine alone, and how the commands speak to the node that runs. Whoever has its token
 * may also let a browser in to the one that is open to the network, or have it ask for a new password.
 */
export class PageServer extends LocalPage {
  constructor(options: PageOptions) {
    super({
      html: options.html,
      token: options.token,
      tickets: options.tickets,
      ...(options.inContainer === undefined ? {} : { inContainer: options.inContainer }),
      open: (call) => (call === 'GET /door' ? pageJson({ door: 'token' }) : undefined),
      call: async (call, ask) => {
        if (call === 'POST /ticket') return pageJson({ ticket: options.door === null ? options.tickets.give() : options.door.ticket() });
        if (call === 'POST /reopen') {
          if (options.door === null) throw new NectaryError('state_conflict', 'this node has no page with a password');
          return pageJson({ code: options.door.reopen() });
        }
        return (await options.more?.(call, ask)) ?? answerNodeCall(options, call, ask.body);
      },
    });
  }
}

export const pageJson = (value: unknown): PageAnswer => ({ type: 'application/json', body: JSON.stringify(value) });

const digest = (text: string): Buffer => createHash('sha256').update(text).digest();

function mustBeFromHere(req: IncomingMessage): void {
  const { host = '', origin } = req.headers;
  // Any port: through SSH the page is at the port of the other end.
  if (!URL.canParse(`http://${host}`) || !isLoopback(new URL(`http://${host}`).hostname)) {
    throw new NectaryError('forbidden', 'the page answers to 127.0.0.1 and localhost only');
  }
  if (origin !== undefined && origin !== `http://${host}`) throw new NectaryError('forbidden', 'the page takes no call from another site');
}

export const pageHeaders = (html: string): Record<string, string> => ({
  'cache-control': 'no-store',
  'content-security-policy': policyFor(html),
  'cross-origin-resource-policy': 'same-origin',
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
});

/** The browser runs the one script and the one style of the page, by their hash, and nothing a text brings in. */
function policyFor(html: string): string {
  const hashOf = (tag: string): string => {
    const inside = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(html)?.[1];
    return inside === undefined ? "'none'" : `'sha256-${digest(inside).toString('base64')}'`;
  };
  return `default-src 'none'; script-src ${hashOf('script')}; style-src ${hashOf('style')}; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;
}
