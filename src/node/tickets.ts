// How a browser is let in to a page with nothing to type.

import { createHash, timingSafeEqual } from 'node:crypto';
import { toBase64Url } from '../protocol/index.ts';
import type { Clock, Random } from '../ports.ts';

/** How long a ticket waits for its browser. */
const TICKET_MS = 2 * 60_000;
const MAX_TICKETS = 20;

const digest = (text: string): Buffer => createHash('sha256').update(text).digest();

/**
 * Lets a browser in with nothing to type: an address that carries a ticket, good once and for a short while, which
 * the page gives back for the token. So the address that is opened, and may stay in a history or in the list of
 * processes, is worth nothing after.
 */
export class Tickets {
  private readonly clock: Clock;
  private readonly random: Random;
  private readonly standing: Buffer | null;
  private readonly out = new Map<string, number>();

  /** `standing`: one that is good for as long as this lasts, and not only once: for what is itself there for a while only (`nectary try`). */
  constructor(clock: Clock, random: Random, standing?: string) {
    this.clock = clock;
    this.random = random;
    this.standing = standing === undefined ? null : digest(standing);
  }

  give(): string {
    const now = this.clock.nowMs();
    for (const [ticket, until] of this.out) if (until <= now || this.out.size >= MAX_TICKETS) this.out.delete(ticket);
    const ticket = toBase64Url(this.random.bytes(24));
    this.out.set(ticket, now + TICKET_MS);
    return ticket;
  }

  /** True once for each ticket given. */
  take(ticket: string): boolean {
    if (this.standing !== null && timingSafeEqual(digest(ticket), this.standing)) return true;
    const until = this.out.get(ticket);
    this.out.delete(ticket);
    return until !== undefined && until > this.clock.nowMs();
  }
}
