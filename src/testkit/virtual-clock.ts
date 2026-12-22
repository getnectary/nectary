import type { Clock } from '../ports.ts';

interface Timer {
  at: number;
  order: number;
  fn: () => void;
}

/**
 * A clock that moves only when the test says so. Timers fire in time order; timers due at the same
 * instant fire in the order they were set. Nothing here waits for real time.
 */
export class VirtualClock implements Clock {
  private now: number;
  private order = 0;
  private timers: Timer[] = [];
  /**
   * Awaited by `advanceAsync` along with pending promises, before each timer: for work that
   * settles outside promises, such as requests on real sockets. Resolves true when it had to wait.
   */
  quiesce: (() => Promise<boolean>) | null = null;

  constructor(startMs = 1_700_000_000_000) {
    this.now = startMs;
  }

  nowMs(): number {
    return this.now;
  }

  after(delayMs: number, fn: () => void): () => void {
    const timer: Timer = { at: this.now + Math.max(0, delayMs), order: this.order++, fn };
    this.timers.push(timer);
    return () => {
      this.timers = this.timers.filter((other) => other !== timer);
    };
  }

  /** Moves time forward, firing every timer that falls due, including ones set by other timers. */
  advance(ms: number): void {
    const target = this.now + ms;
    for (;;) {
      const due = this.timers
        .filter((timer) => timer.at <= target)
        .sort((a, b) => a.at - b.at || a.order - b.order)[0];
      if (due === undefined) break;
      this.timers = this.timers.filter((timer) => timer !== due);
      this.now = Math.max(this.now, due.at);
      due.fn();
    }
    this.now = target;
  }

  /**
   * Like `advance`, for code that awaits: after each timer, and before the first, every promise
   * that can settle does, so a timer set by a continuation still fires within the same advance.
   * Only promises, never real time, decide what runs, so the order is the same every run.
   */
  async advanceAsync(ms: number): Promise<void> {
    const target = this.now + ms;
    await this.drain();
    for (;;) {
      const due = this.timers
        .filter((timer) => timer.at <= target)
        .sort((a, b) => a.at - b.at || a.order - b.order)[0];
      if (due === undefined) break;
      this.timers = this.timers.filter((timer) => timer !== due);
      this.now = Math.max(this.now, due.at);
      due.fn();
      await this.drain();
    }
    this.now = target;
  }

  /** Until a full turn passes with nothing left to wait for: waiting may set more work going. */
  private async drain(): Promise<void> {
    do await drain();
    while (this.quiesce !== null && (await this.quiesce()));
  }

  /** Jumps to the next timer and fires it. Returns false when no timer is pending. */
  advanceToNext(): boolean {
    const next = [...this.timers].sort((a, b) => a.at - b.at || a.order - b.order)[0];
    if (next === undefined) return false;
    this.advance(next.at - this.now);
    return true;
  }

  get pending(): number {
    return this.timers.length;
  }
}

/** Lets every pending promise continuation run: a macrotask comes only after all microtasks. */
function drain(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}
