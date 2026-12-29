// The queen's event list as a long-poll: what `wait` stands on. A call is always bounded, so it
// stays under MCP tool-call limits and every caller gets an answer.

import { NectaryError, type KeyId } from '../protocol/index.ts';
import type { Clock } from '../ports.ts';
import type { NodeEvent, Store } from './store.ts';

/** The longest a single call waits. Longer requests are cut to this, not refused. */
export const MAX_WAIT_MS = 30_000;
/** The most events one answer carries; the caller asks again from the last cursor for more. */
export const MAX_EVENTS_PER_CALL = 1_000;

interface Waiter {
  queen: KeyId;
  cursor: number;
  resolve: (events: NodeEvent[]) => void;
  cancelTimer: () => void;
}

export class EventFeed {
  private readonly waiters = new Set<Waiter>();

  private readonly store: Store;
  private readonly clock: Clock;

  constructor(
    store: Store,
    clock: Clock,
  ) {
    this.store = store;
    this.clock = clock;
    store.onEvents((queen) => this.wake(queen));
  }

  /**
   * Events of `queen` after `cursor`: at once when there are some, else as soon as one is
   * committed, else an empty list once `waitMs` has passed on the clock. Reads only, so asking
   * again with the same cursor gives the same events.
   */
  events(queen: KeyId, cursor: number, waitMs: number): Promise<NodeEvent[]> {
    if (!Number.isSafeInteger(cursor) || cursor < 0) {
      throw new NectaryError('bad_request', 'cursor must be a whole number, 0 or more');
    }
    if (!Number.isSafeInteger(waitMs) || waitMs < 0) {
      throw new NectaryError('bad_request', 'wait_ms must be a whole number, 0 or more');
    }
    const ready = this.read(queen, cursor);
    if (ready.length > 0 || waitMs === 0) return Promise.resolve(ready);

    return new Promise((resolve) => {
      const waiter: Waiter = {
        queen,
        cursor,
        resolve,
        cancelTimer: this.clock.after(Math.min(waitMs, MAX_WAIT_MS), () => {
          this.waiters.delete(waiter);
          resolve([]);
        }),
      };
      this.waiters.add(waiter);
    });
  }

  private wake(queen: KeyId): void {
    for (const waiter of this.waiters) {
      if (waiter.queen !== queen) continue;
      const events = this.read(queen, waiter.cursor);
      if (events.length === 0) continue;
      this.waiters.delete(waiter);
      waiter.cancelTimer();
      waiter.resolve(events);
    }
  }

  private read(queen: KeyId, cursor: number): NodeEvent[] {
    return this.store.listEvents(queen, cursor).slice(0, MAX_EVENTS_PER_CALL);
  }
}
