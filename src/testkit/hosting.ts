// What a scenario needs to treat a node or a worker as a machine: a clock that dies with it, a node
// that can go down and come back from its store, and a link that a test can cut or tamper with.

import type { Clock, Random } from '../ports.ts';
import { NoReply } from '../worker/index.ts';
import { Node, type LeaseOptions, type Store } from '../node/index.ts';

/**
 * A machine's view of the shared clock. `kill()` is the machine dying: every timer it set is gone
 * and it can set no more, so whatever it was awaiting never resumes.
 */
export class ScopedClock implements Clock {
  private readonly cancels = new Set<() => void>();
  private dead = false;

  private readonly clock: Clock;

  constructor(clock: Clock) {
    this.clock = clock;
  }

  nowMs(): number {
    return this.clock.nowMs();
  }

  after(delayMs: number, fn: () => void): () => void {
    if (this.dead) return () => undefined;
    const cancel = this.clock.after(delayMs, () => {
      this.cancels.delete(cancel);
      fn();
    });
    this.cancels.add(cancel);
    return () => {
      this.cancels.delete(cancel);
      cancel();
    };
  }

  kill(): void {
    this.dead = true;
    for (const cancel of this.cancels) cancel();
    this.cancels.clear();
  }

  get alive(): boolean {
    return !this.dead;
  }
}

/**
 * The node as a process over a store that outlives it. `restart` kills the running node (its
 * timers and the calls in flight, which get no reply), keeps it down for a while, then builds a new
 * one over the same store and calls `recover()`, as a real restart would.
 */
export class NodeHost {
  node: Node;
  up = true;
  restarts = 0;
  private scope: ScopedClock;
  private readonly inFlight = new Set<(error: Error) => void>();

  readonly store: Store;
  private readonly clock: Clock;
  private readonly options: Partial<LeaseOptions>;
  private readonly random: (restart: number) => Random;

  constructor(store: Store, clock: Clock, random: (restart: number) => Random, options: Partial<LeaseOptions> = {}) {
    this.random = random;
    this.store = store;
    this.clock = clock;
    this.options = options;
    this.scope = new ScopedClock(clock);
    this.node = new Node(store, this.scope, random(0), options);
  }

  /** A stand-in for the node that always reaches the one running now. */
  facade(): Node {
    const host = this;
    return {
      get jobs() {
        return host.node.jobs;
      },
      get leases() {
        return host.node.leases;
      },
      get claims() {
        return host.node.claims;
      },
      get feed() {
        return host.node.feed;
      },
      get conduct() {
        return host.node.conduct;
      },
    } as unknown as Node;
  }

  /** Stops the node now; it comes back after `downMs`, rebuilt from the store. */
  async restart(downMs = 0): Promise<void> {
    this.down();
    if (downMs > 0) await new Promise<void>((resolve) => this.clock.after(downMs, resolve));
    this.restarts += 1;
    this.scope = new ScopedClock(this.clock);
    this.node = new Node(this.store, this.scope, this.random(this.restarts), this.options);
    this.node.recover();
    this.up = true;
  }

  private down(): void {
    this.up = false;
    this.scope.kill();
    for (const reject of this.inFlight) reject(new NoReply('the node went down during the call'));
    this.inFlight.clear();
  }

  /** A call to the node: no reply while it is down, and none for a call it was serving when it went down. */
  call<T>(fn: () => Promise<T>): Promise<T> {
    if (!this.up) return Promise.reject(new NoReply('the node is down'));
    let reject!: (error: Error) => void;
    const cut = new Promise<never>((_, rejectWith) => {
      reject = rejectWith;
    });
    this.inFlight.add(reject);
    let reply: Promise<T>;
    try {
      reply = fn();
    } catch (error) {
      reply = Promise.reject(error);
    }
    return Promise.race([reply, cut]).finally(() => this.inFlight.delete(reject));
  }
}

/**
 * Wraps every method of a link: `around` gets the method name and the call, and decides what the
 * caller sees. For links that are cut, gated by a node that is down, or tampered with.
 */
export function wrapLink<T extends object>(inner: T, around: (method: string, args: unknown[], call: () => Promise<unknown>) => Promise<unknown>): T {
  return new Proxy(inner, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver) as unknown;
      if (typeof value !== 'function') return value;
      return (...args: unknown[]) =>
        around(String(property), args, () => (value as (...a: unknown[]) => Promise<unknown>).apply(target, args));
    },
  });
}
