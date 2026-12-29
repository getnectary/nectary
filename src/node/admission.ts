// The keys the node works for now. Its operator may take one out while the node runs, so everything
// that hands out work or speaks of a worker asks here each time.

import type { KeyId } from '../protocol/index.ts';

export type Role = 'queen' | 'worker';

export interface Admitted {
  queens: KeyId[];
  workers: KeyId[];
  /** What whoever runs the node calls some of them. */
  names?: Record<KeyId, string>;
}

export class Admission {
  /** Null: nobody said, so every key is in. The server in front still checks each call. */
  private now: { queens: Set<KeyId>; workers: Set<KeyId> } | null = null;

  set(admitted: Admitted): void {
    this.now = { queens: new Set(admitted.queens), workers: new Set(admitted.workers) };
  }

  queen(key: KeyId): boolean {
    return this.now?.queens.has(key) ?? true;
  }

  worker(key: KeyId): boolean {
    return this.now?.workers.has(key) ?? true;
  }
}
