// Who may use a page that is open to a network, that of a node or that of a machine that lends itself: one password, for
// whoever runs it. Until there is one, the page takes nothing but a code that was printed where it was started, so that
// only its owner can set the first.
//
// Whoever tries passwords is what this is built against. Each try costs the same work, right or wrong, one is worked
// on at a time so that trying takes no more of the machine than that, and few are taken in a while. A password is kept
// as its hash, and a session as the hash of what its browser has.

import { createHash, scrypt, timingSafeEqual } from 'node:crypto';
import { fromBase64Url, NectaryError, toBase64Url } from '../protocol/index.ts';
import type { Clock, Random } from '../ports.ts';
import { Tickets } from './tickets.ts';

export const MIN_PASSWORD_CHARS = 10;
export const MAX_PASSWORD_CHARS = 200;
export const DOOR_SESSION_MS = 7 * 24 * 3_600_000;
const MAX_SESSIONS = 50;
/** Wrong tries in this long, from one place and from all of them. */
export const TRIES_MS = 10 * 60_000;
export const MAX_TRIES_PLACE = 10;
export const MAX_TRIES = 100;
/** Waiting for their turn: more than this many at once is nobody typing a password. */
const MAX_IN_LINE = 5;
/** The work of one try: a fifth of a second and 32 MB. */
const COST: Cost = { n: 2 ** 15, r: 8, p: 3 };
/** With nothing that is read or typed as something else: no i, l, o, u. */
const LETTERS = '0123456789abcdefghjkmnpqrstvwxyz';
const CODE_CHARS = 10;

export interface Cost {
  n: number;
  r: number;
  p: number;
}

/** A password as it is kept, with the work it was made with. */
export interface KeptPassword extends Cost {
  salt: string;
  hash: string;
}

/** How whatever it is the door of is called to a person. */
export interface DoorOf {
  it: string;
  machine: string;
  /** What lets a browser in from there. */
  page: string;
}
const OF_NODE: DoorOf = { it: 'this node', machine: 'the machine of the node', page: 'nectary node page' };

export interface DoorOptions {
  of?: DoorOf;
  clock: Clock;
  random: Random;
  /** The password as it is kept; null while there is none. */
  kept: () => KeptPassword | null;
  keep: (password: KeptPassword | null) => void;
  /** Told of what whoever runs the node should know. */
  say: (line: string) => void;
  cost?: Cost;
}

const digest = (text: string): Buffer => createHash('sha256').update(text).digest();
/** Of equal length whatever was given, so that the time it takes says nothing. */
const same = (one: string, other: string): boolean => timingSafeEqual(digest(one), digest(other));

/** A code as it was typed: with or without its dash, and with what is easily read as something else. */
const typed = (code: string): string => code.toLowerCase().replace(/[^0-9a-z]/g, '').replaceAll('o', '0').replace(/[il]/g, '1');

export class Door {
  private readonly options: DoorOptions;
  private readonly of: DoorOf;
  private readonly tickets: Tickets;
  /** By the hash of what the browser has. */
  private readonly sessions = new Map<string, number>();
  /** When each wrong try was, by where it came from. One under way counts until it proves right. */
  private tries: Array<{ from: string; at_ms: number }> = [];
  /** What sets the first password, or set it: the same call sent again is no fault. */
  private readonly codes: { open: string; used: string | null };
  private last: Promise<unknown> = Promise.resolve();
  private inLine = 0;

  constructor(options: DoorOptions) {
    this.options = options;
    this.of = options.of ?? OF_NODE;
    this.tickets = new Tickets(options.clock, options.random);
    this.codes = { open: this.newCode(), used: null };
  }

  get isSet(): boolean {
    return this.options.kept() !== null;
  }

  /** What the first visit is asked for; null once there is a password. */
  get code(): string | null {
    return this.isSet ? null : `${this.codes.open.slice(0, CODE_CHARS / 2)}-${this.codes.open.slice(CODE_CHARS / 2)}`;
  }

  /** Sets the first password, and lets in whoever did. */
  async first(code: string, password: string, from: string): Promise<string> {
    const tried = this.try(from);
    const given = typed(code);
    if (this.codes.used !== null && same(given, this.codes.used)) {
      if (!(await this.matches(password))) throw new NectaryError('state_conflict', 'this code set another password already: go in with that one');
      return this.letIn(tried);
    }
    if (this.isSet) throw new NectaryError('state_conflict', `${this.of.it} has a password already: go in with it`);
    if (!same(given, this.codes.open)) throw new NectaryError('forbidden', `that is not the code ${this.of.it} printed when it last started`);
    // It is the code that is tried here: with it, a password that is not taken is no try.
    this.right(tried);
    const words = checked(password);
    const { n, r, p } = this.options.cost ?? COST;
    const salt = this.options.random.bytes(16);
    const hash = await this.worked(words, salt, { n, r, p });
    // Another one may have set it while this one was worked on.
    if (this.isSet) return this.first(code, password, from);
    this.codes.used = given;
    this.options.keep({ salt: toBase64Url(salt), hash: toBase64Url(hash), n, r, p });
    this.options.say('its page has a password from now on');
    return this.newSession();
  }

  async enter(password: string, from: string): Promise<string> {
    const tried = this.try(from);
    if (!this.isSet) throw new NectaryError('state_conflict', `${this.of.it} has no password yet: the first visit sets it, with the code it printed when it started`);
    const matched = await this.matches(password).catch((thrown: unknown) => {
      // Turned away for the line of others, the password was not looked at: it is no wrong try of this place.
      this.right(tried);
      throw thrown;
    });
    if (!matched) throw new NectaryError('forbidden', 'that is not the password');
    return this.letIn(tried);
  }

  /** Lets one browser in with nothing to type, for whoever is at the machine of the node. */
  ticket(): string {
    return this.tickets.give();
  }

  enterWith(ticket: string): string {
    if (!this.tickets.take(ticket)) throw new NectaryError('forbidden', `that address was good once, and for two minutes: ${this.of.page}, on ${this.of.machine}, prints another`);
    return this.newSession();
  }

  /** Whether that is what a browser was given when it was let in, and still good. */
  holds(session: string | undefined): boolean {
    if (session === undefined) return false;
    const until = this.sessions.get(toBase64Url(digest(session)));
    return until !== undefined && until > this.options.clock.nowMs();
  }

  leave(session: string | undefined): void {
    if (session !== undefined) this.sessions.delete(toBase64Url(digest(session)));
  }

  /** For a password that was forgotten, or that somebody else has: it is good no more, nor is any session. Gives the code for the next. */
  reopen(): string {
    if (this.isSet) {
      this.options.keep(null);
      this.codes.open = this.newCode();
      this.codes.used = null;
      this.options.say('the password of its page was taken away');
    }
    this.sessions.clear();
    return this.code!;
  }

  private newCode(): string {
    return Array.from(this.options.random.bytes(CODE_CHARS), (byte) => LETTERS[byte % LETTERS.length]).join('');
  }

  private letIn(tried: { from: string; at_ms: number }): string {
    this.right(tried);
    return this.newSession();
  }

  private newSession(): string {
    const now = this.options.clock.nowMs();
    for (const [one, until] of this.sessions) if (until <= now || this.sessions.size >= MAX_SESSIONS) this.sessions.delete(one);
    const session = toBase64Url(this.options.random.bytes(32));
    this.sessions.set(toBase64Url(digest(session)), now + DOOR_SESSION_MS);
    return session;
  }

  /** Counted before it is worked on: many sent at once are as many tries. */
  private try(address: string): { from: string; at_ms: number } {
    const now = this.options.clock.nowMs();
    const from = placeOf(address);
    this.tries = this.tries.filter(({ at_ms }) => now - at_ms < TRIES_MS);
    const here = this.tries.filter((one) => one.from === from);
    const over = here.length >= MAX_TRIES_PLACE ? here : this.tries.length >= MAX_TRIES ? this.tries : null;
    if (over !== null) {
      const retryAfterS = Math.max(1, Math.ceil((over[0]!.at_ms + TRIES_MS - now) / 1000));
      throw new NectaryError('rate_limited', `too many wrong tries: the next is taken in ${Math.ceil(retryAfterS / 60)} min. On ${this.of.machine}, ${this.of.page} lets you in now`, { retryAfterS });
    }
    const tried = { from, at_ms: now };
    this.tries.push(tried);
    if (this.tries.length === MAX_TRIES || here.length + 1 === MAX_TRIES_PLACE) this.options.say(`its page takes no more passwords from ${here.length + 1 === MAX_TRIES_PLACE ? from : 'anybody'} for a while: too many wrong ones`);
    return tried;
  }

  private right(tried: { from: string; at_ms: number }): void {
    this.tries = this.tries.filter((one) => one !== tried);
  }

  private async matches(password: string): Promise<boolean> {
    const kept = this.options.kept();
    if (kept === null || password.length > MAX_PASSWORD_CHARS) return false;
    const hash = await this.worked(password.normalize('NFKC'), fromBase64Url(kept.salt)!, kept);
    return same(toBase64Url(hash), kept.hash);
  }

  private worked(password: string, salt: Uint8Array, { n, r, p }: Cost): Promise<Uint8Array> {
    if (this.inLine >= MAX_IN_LINE) throw new NectaryError('rate_limited', 'others are trying passwords right now: try again', { retryAfterS: 2 });
    this.inLine += 1;
    const work = this.last.then(
      () =>
        new Promise<Uint8Array>((resolve, reject) => {
          scrypt(password, salt, 32, { N: n, r, p, maxmem: 256 * r * (n + p) }, (error, hash) => (error === null ? resolve(hash) : reject(error)));
        }),
    );
    this.last = work.catch(() => undefined).finally(() => (this.inLine -= 1));
    return work;
  }
}

function checked(password: string): string {
  // The same letters typed on another keyboard are the same password.
  const words = password.normalize('NFKC');
  if (words.length < MIN_PASSWORD_CHARS || words.length > MAX_PASSWORD_CHARS) throw new NectaryError('bad_request', `a password of ${MIN_PASSWORD_CHARS} characters or more, ${MAX_PASSWORD_CHARS} at most`);
  if (new Set(words).size < 4) throw new NectaryError('bad_request', 'that password is one or a few characters over and over');
  return words;
}

/** Whoever has one IPv6 address has all those that begin the same. */
function placeOf(address: string): string {
  const v4 = /^(?:::ffff:)?(\d+\.\d+\.\d+\.\d+)$/i.exec(address)?.[1];
  if (v4 !== undefined || !address.includes(':')) return v4 ?? address;
  const [head = '', tail] = address.toLowerCase().split('%')[0]!.split('::');
  const first = head === '' ? [] : head.split(':');
  const last = tail === undefined || tail === '' ? [] : tail.split(':');
  const whole = tail === undefined ? first : [...first, ...Array.from({ length: Math.max(0, 8 - first.length - last.length) }, () => '0'), ...last];
  return `${whole.slice(0, 4).map((part) => part.replace(/^0+(?=.)/, '')).join(':')}::`;
}
