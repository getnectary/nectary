// A page that is open to a network: that of a node, at the same address the machines use so that there is one to remember,
// and that of a machine that lends itself and has no screen of its own. It is open to all that reach it, so it says nothing but that it is there until a browser is let in: by a password
// (door.ts), kept from then on as a cookie that no script can read and that goes nowhere but back here.
//
// A browser does what any site it has open tells it to. So a call that changes something has to come from this page: it
// says so in headers that a site cannot set. Text of others is written as text, and the browser runs the one
// script of the page and nothing a text brings in.
//
// That of a node also hands out, to anybody, what a machine with nothing on it needs to join: this very program, and the
// script that puts it there.

import type { IncomingMessage } from 'node:http';
import { z } from 'zod';
import { NectaryError } from '../protocol/index.ts';
import { DOOR_SESSION_MS, type Door } from './door.ts';
import { pageHeaders, pageJson, type PageAnswer } from './page.ts';
import { parseWire } from './wire.ts';

const FirstSchema = z.object({ code: z.string().min(1).max(64), password: z.string().max(1024), address: z.string().min(1).max(300).optional() }).strict();
const EnterSchema = z.union([z.object({ password: z.string().max(1024) }).strict(), z.object({ ticket: z.string().min(1).max(200) }).strict()]);

export interface FrontPageOptions {
  /** Answers `call` ("GET /state") of a browser that was let in; undefined: the page has no such call. */
  call: (call: string, body: () => Promise<unknown>) => Promise<PageAnswer | undefined>;
  /** Told on the first visit where other machines reach it. Missing where nobody has to know. */
  address?: (origin: string) => void;
  /** One file of HTML, its style and its script inside: nothing else is loaded. */
  html: string;
  door: Door;
  /** Tells the cookie of this page from that of another at the same host: a browser keeps them by host, whatever the port. */
  name: string;
  /** Files anybody may have, by path. */
  files?: Record<string, () => PageAnswer>;
}

export type FrontAnswer = PageAnswer & { headers: Record<string, string> };

export class FrontPage {
  private readonly options: FrontPageOptions;
  private readonly headers: Record<string, string>;
  private readonly cookie: string;

  constructor(options: FrontPageOptions) {
    this.options = options;
    this.headers = pageHeaders(options.html);
    // With that beginning a browser takes it only over TLS, for this host alone, and no neighbour can plant one.
    this.cookie = `__Host-nectary-${options.name}`;
  }

  /** `origins`: those it is known to be reached by. `body`: what came with the call, as JSON. */
  async answer(req: IncomingMessage, path: string, origins: ReadonlySet<string>, body: () => Promise<unknown>): Promise<FrontAnswer> {
    const call = `${req.method ?? ''} ${path}`;
    const { door, files = {}, html } = this.options;
    if (call === 'GET /') return this.with({ type: 'text/html; charset=utf-8', body: html });
    const file = req.method === 'GET' && Object.hasOwn(files, path) ? files[path] : undefined;
    if (file !== undefined) return this.with(file());

    mustBeFromPage(req, origins);
    const session = cookieIn(req, this.cookie);
    const from = req.socket.remoteAddress ?? '';
    if (call === 'GET /door') return this.with(pageJson({ door: 'password', set: door.isSet, in: door.holds(session) }));
    if (call === 'POST /first') {
      const { code, password, address } = parseWire(FirstSchema, 'first visit', await body());
      if (address !== undefined && this.options.address === undefined) throw new NectaryError('bad_request', 'this page is told no address');
      // Looked at before, so that a wrong one does not leave the visit half done; taken after, once whoever visits has shown it is theirs.
      const origin = address === undefined ? undefined : httpsOrigin(address);
      const given = await door.first(code, password, from);
      if (origin !== undefined) this.options.address?.(origin);
      return this.with(pageJson({ in: true }), given);
    }
    if (call === 'POST /enter') {
      const how = parseWire(EnterSchema, 'entry', await body());
      return this.with(pageJson({ in: true }), 'ticket' in how ? door.enterWith(how.ticket) : await door.enter(how.password, from));
    }
    if (call === 'POST /leave') {
      door.leave(session);
      return this.with(pageJson({ in: false }), null);
    }
    if (!door.holds(session)) throw new NectaryError('unauthenticated', 'this browser is not let in, or not any more');
    const answer = await this.options.call(call, body);
    if (answer === undefined) throw new NectaryError('not_found', `nothing at ${call}`);
    return this.with(answer);
  }

  /** `session`: what the browser is to keep; null: it is to forget it. */
  private with(answer: PageAnswer, session?: string | null): FrontAnswer {
    const kept: Record<string, string> = session === undefined ? {} : { 'set-cookie': `${this.cookie}=${session ?? ''}; Path=/; Max-Age=${session === null ? 0 : DOOR_SESSION_MS / 1000}; HttpOnly; Secure; SameSite=Strict` };
    return { ...answer, headers: { ...this.headers, ...kept } };
  }
}

/** What a URL may have for a host is more than what a name is made of, and this one ends in a line that a person pastes in a terminal. */
const HOST = /^([a-z0-9.-]+|\[[0-9a-f:.]+\])$/;

/** An address other machines are told, with nothing after its port. */
export function httpsOrigin(text: string): string {
  const url = URL.canParse(text) ? new URL(text) : null;
  if (url === null || url.protocol !== 'https:' || url.username !== '' || url.password !== '' || url.pathname !== '/' || url.search !== '' || !HOST.test(url.hostname) || /^(0\.0\.0\.0|\[::\])$/.test(url.hostname)) {
    throw new NectaryError('bad_request', 'not an address for other machines, such as https://192.168.1.5:7443');
  }
  return url.origin;
}

function cookieIn(req: IncomingMessage, name: string): string | undefined {
  for (const one of (req.headers.cookie ?? '').split(';')) {
    const at = one.indexOf('=');
    if (at > 0 && one.slice(0, at).trim() === name) return one.slice(at + 1).trim();
  }
  return undefined;
}

function mustBeFromPage(req: IncomingMessage, origins: ReadonlySet<string>): void {
  const { origin, host = '', 'sec-fetch-site': site } = req.headers;
  const elsewhere = new NectaryError('forbidden', 'the page takes no call from another site');
  if (site !== undefined && site !== 'same-origin' && site !== 'none') throw elsewhere;
  if (req.method === 'GET' && origin === undefined) return;
  // The page's own calls say where they are from. What stands in front may have changed the host, not the addresses the node knows.
  if (origin === undefined || !(origin === `https://${host}` || origins.has(origin))) throw elsewhere;
}
