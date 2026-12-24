// The keys the node works for now. Its operator may take one out while the node runs, so everything
// that hands out work or speaks of a donor asks here each time.

import type { KeyId } from '../protocol/index.ts';

export type Role = 'project' | 'donor';

export interface Admitted {
  projects: KeyId[];
  donors: KeyId[];
  /** What whoever runs the node calls some of them. */
  names?: Record<KeyId, string>;
}

export class Admission {
  /** Null: nobody said, so every key is in. The server in front still checks each call. */
  private now: { projects: Set<KeyId>; donors: Set<KeyId> } | null = null;

  set(admitted: Admitted): void {
    this.now = { projects: new Set(admitted.projects), donors: new Set(admitted.donors) };
  }

  project(key: KeyId): boolean {
    return this.now?.projects.has(key) ?? true;
  }

  donor(key: KeyId): boolean {
    return this.now?.donors.has(key) ?? true;
  }
}
